import { describe, expect, it } from "bun:test";

const meetingNotificationsSrc = await Bun.file("src/hooks/useMeetingNotifications.ts").text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriSrc = await Bun.file("src-tauri/src/lib.rs").text();
const tauriRealtimeSrc = await Bun.file("src-tauri/src/realtime.rs").text();
const tauriSyncSrc = await Bun.file("src-tauri/src/sync.rs").text();
const tauriVaultsSrc = await Bun.file("src-tauri/src/vaults.rs").text();
const tauriOauthSrc = await Bun.file("src-tauri/src/oauth.rs").text();
const tauriDbConfigSrc = await Bun.file("src-tauri/src/db_config.rs").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();
const settingsViewSrc = await Bun.file("src/components/settings/SettingsView.tsx").text();
const appSrc = await Bun.file("src/App.tsx").text();
const sqliteSchemaSrc = await Bun.file("shared/sql/sqlite_schema_v2.sql").text();
const syncTypesSrc = await Bun.file("sync/src/lib.rs").text();
const sharedTypesSrc = await Bun.file("shared/src/types.rs").text();
const serverOauthSrc = await Bun.file("server/src/oauth.rs").text();
const sessionDropdownSrc = await Bun.file("src/components/SessionDropdown.tsx").text();
const sessionCardsViewSrc = await Bun.file("src/components/SessionCardsView.tsx").text();
const syncEngineSrc = await Bun.file("src/lib/syncEngine.ts").text();
const entityRegistrySrc = await Bun.file("src/lib/entityRegistry.ts").text();

describe("calendar lookahead regression coverage", () => {
  it("runs lookahead immediately on startup and keeps it enabled on desktop", () => {
    expect(appSrc).toContain("const runStartupCalendarMaterialization = async");
    expect(appSrc).toContain("autoLinkCalendarEventsDetailed(");
    expect(appSrc).toContain("readStartupCalendarLookaheadPreference()");
    expect(appSrc).not.toContain("if (isDesktop()) {\n      return;\n    }\n\n    const runStartupCalendarMaterialization");
  });

  it("browser lookahead can create missing accounts and sessions", () => {
    expect(browserPlatformSrc).toContain("runBrowserServerCalendarSync(");
    expect(browserPlatformSrc).toContain('"auto-link"');
    expect(browserPlatformSrc).toContain("materializedSessionCount");
    expect(serverOauthSrc).toContain("get_or_create_account_for_domain");
    expect(serverOauthSrc).toContain("materialized_session_count += 1");
    expect(serverOauthSrc).toContain("created_or_updated_sessions");
  });

  it("desktop lookahead auto-creates unmatched external accounts in the active vault", () => {
    expect(tauriSrc).toContain("post_server_calendar_sync_detailed(");
    expect(tauriSrc).toContain('"auto-link"');
    expect(tauriSrc).toContain("resolve_calendar_metrics_config_for_auto_link");
    expect(serverOauthSrc).toContain("get_or_create_account_for_domain");
    expect(serverOauthSrc).toContain(".upsert_session(");
  });

  it("lookahead settings are read from workspace config and persisted back to it", () => {
    expect(appSrc).toContain('invoke<{');
    expect(appSrc).toContain('}>("get_workspace_config")');
    expect(appSrc).toContain('>("get_workspace_config")');
    expect(settingsViewSrc).toContain('workspaceConfigData?.calendar_lookahead_config');
    expect(settingsViewSrc).toContain('invoke("set_workspace_calendar_lookahead_config"');
    expect(settingsViewSrc).toContain('workspaceConfigData?.calendar_metrics_config');
    expect(settingsViewSrc).toContain('invoke("set_workspace_calendar_metrics_config"');
    expect(settingsViewSrc).toContain('workspaceConfigData?.calendar_domain_rules');
    expect(settingsViewSrc).toContain('invoke("set_workspace_calendar_domain_rules"');
    expect(settingsViewSrc).toContain('workspaceConfigData.account_stages');
    expect(settingsViewSrc).toContain('invoke("set_workspace_account_stages"');
    expect(browserPlatformSrc).toContain('case "set_workspace_account_stages":');
    expect(browserPlatformSrc).toContain('case "set_workspace_calendar_domain_rules":');
  });

  it("normalizes partner meetings as a first-class meeting class", () => {
    expect(sqliteSchemaSrc).toContain("meeting_class TEXT");
    expect(syncTypesSrc).toContain("pub meeting_class: Option<String>");
    expect(sharedTypesSrc).toContain("pub meeting_class: Option<String>");
    expect(browserPlatformSrc).toContain("type BrowserMeetingClass = \"internal\" | \"partner\" | \"external\"");
    expect(serverOauthSrc).toContain("enum MeetingClass");
    expect(serverOauthSrc).toContain("fn classify_calendar_event");
    expect(serverOauthSrc).toContain("meeting_class.as_str()");
    expect(sharedTypesSrc).toContain("pub struct CalendarDomainRules");
    expect(settingsViewSrc).toContain("toPersistedCalendarDomainRules");
    expect(settingsViewSrc).toContain("partner_domains");
    expect(settingsViewSrc).toContain("ignored_domains");
    expect(serverOauthSrc).toContain("normalize_ignored_domains");
    expect(settingsViewSrc).toContain("include_partner_meetings");
    expect(serverOauthSrc).not.toContain('"internal_meeting"');
    expect(sessionDropdownSrc).toContain("session.meeting_class");
    expect(sessionCardsViewSrc).toContain("session.meeting_class");
    expect(sessionDropdownSrc).not.toContain("internalMeeting");
    expect(sessionCardsViewSrc).not.toContain("internalMeeting");
  });

  it("scopes calendar event authority to the calendar owner", () => {
    expect(sqliteSchemaSrc).toContain("ux_sessions_owner_calendar_event");
    expect(sqliteSchemaSrc).toContain("ON sessions(owner_email, calendar_event_id)");
    expect(sqliteSchemaSrc).not.toContain("ux_sessions_calendar_event_id");
    expect(tauriSessionsSrc).toContain("ON CONFLICT(owner_email, calendar_event_id)");
    expect(tauriSessionsSrc).toContain("LOWER(owner_email) = LOWER(?2)");
    expect(browserPlatformSrc).toContain("function calendarSessionOwnedBy");
    expect(browserPlatformSrc).toContain(").filter((session) => calendarSessionOwnedBy(session, ownerEmail))");
    expect(browserPlatformSrc).toContain("calendarSessionOwnedBy(session, ownerEmail)");
    expect(browserPlatformSrc).toContain("function shouldIncludeOwnedOrLegacyManualSession");
    expect(browserPlatformSrc).toContain("String(session.calendar_event_id ?? \"\").trim().length === 0");
    expect(tauriSessionsSrc).toContain("AND (s.calendar_event_id IS NULL OR TRIM(s.calendar_event_id) = '')");
    expect(syncTypesSrc.slice(
      syncTypesSrc.indexOf("pub struct SessionData"),
      syncTypesSrc.indexOf("pub struct SessionNoteData"),
    )).toContain("pub owner_email: Option<String>");
    expect(tauriRealtimeSrc).toContain("data.owner_email.as_deref()");
    expect(tauriSrc).toContain("owner_email: session.owner_email");
    expect(browserPlatformSrc).toContain("owner_email: ownerEmail");
    expect(browserPlatformSrc).toContain("owner_email: updatedSession.owner_email ?? ownerEmail");
    expect(syncEngineSrc).toContain("owner-scoped calendar_event_id");
    expect(entityRegistrySrc).toContain("owner_email: (data.owner_email as string) ?? null");
  });

  it("ignores Google resource calendar attendees by default", () => {
    expect(sharedTypesSrc).toContain("DEFAULT_CALENDAR_IGNORED_DOMAINS");
    expect(sharedTypesSrc).toContain("resource.calendar.google.com");
    expect(serverOauthSrc).toContain("normalize_ignored_domains");
    expect(serverOauthSrc).toContain('normalized == "resource.calendar.google.com"');
    expect(tauriSrc).toContain("normalize_ignored_domains");
    expect(browserPlatformSrc).toContain("DEFAULT_CALENDAR_IGNORED_DOMAINS");
    expect(settingsViewSrc).toContain("DEFAULT_CALENDAR_IGNORED_DOMAINS");
    expect(appSrc).toContain("DEFAULT_CALENDAR_IGNORED_DOMAINS");
  });

  it("defaults Google Calendar sync off for dev builds unless explicitly enabled", () => {
    expect(tauriDbConfigSrc).toContain("pub fn default_calendar_sync_enabled() -> bool");
    expect(tauriDbConfigSrc).toContain("!is_dev_build()");
    expect(tauriVaultsSrc).toContain("crate::db_config::default_calendar_sync_enabled()");
    expect(tauriSyncSrc).toContain("calendar_sync_enabled: AtomicBool::new(");
    expect(tauriSyncSrc).toContain("crate::db_config::default_calendar_sync_enabled()");
    expect(tauriOauthSrc).toContain("unwrap_or_else(crate::db_config::default_calendar_sync_enabled)");
    expect(tauriSrc).toContain("fn apply_calendar_sync_build_default");
    expect(tauriSrc).toContain("sync_settings.calendar_sync_explicitly_set");
    expect(tauriSrc).toContain("let default_enabled = db_config::default_calendar_sync_enabled();");
    expect(browserPlatformSrc).toContain("function getDefaultCalendarSyncEnabled()");
    expect(browserPlatformSrc).toContain("return !Boolean(import.meta.env?.DEV);");
    expect(browserPlatformSrc).toContain("raw == null ? getDefaultCalendarSyncEnabled() : raw === \"1\"");
  });
});
