// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#![recursion_limit = "512"]
mod account_favicons;
mod account_transcripts;
mod acronyms;
mod agent;
mod audio;
mod avatar;
mod chat;
mod crawler;
mod db_config;
mod docs;
#[cfg(target_os = "macos")]
mod dock_icon;
mod learning;
mod note_crdt;
mod oauth;
mod people;
mod profiles;
mod proxy;
mod realtime;
mod recommendations;
mod resource_preview;
mod sessions;
mod storage;
mod subscription;
mod sync;
mod sync_events;
mod telemetry;
#[cfg(target_os = "macos")]
mod title_bar;
mod transcription;
mod updater;
mod vaults;
mod vectordb;
mod vocabulary;
#[cfg(target_os = "macos")]
mod window_glass;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static ACCOUNT_ASSIGNEE_MUTATION_SEND_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
use tauri::menu::{Menu, MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, Wry};
#[cfg(target_os = "macos")]
use tauri_nspanel::{tauri_panel, ManagerExt as _, StyleMask, WebviewWindowExt as _};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "macos")]
tauri_panel! {
    panel!(MeetingNotificationPanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: false,
            is_floating_panel: true,
            hides_on_deactivate: false
        }
    })
}

fn account_assignee_mutation_send_lock() -> &'static tokio::sync::Mutex<()> {
    ACCOUNT_ASSIGNEE_MUTATION_SEND_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}
use tokio::sync::mpsc;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{debug, error, info, warn};

static WINDOW_COUNTER: AtomicU32 = AtomicU32::new(1);
const ENABLE_MEETING_INDICATOR_MONITORING: bool = false;

static TRAY_MEETINGS_CACHE: OnceLock<Mutex<Vec<oauth::CalendarEvent>>> = OnceLock::new();
static WEBVIEW_HEALTH_FAILURES: OnceLock<Mutex<HashMap<String, u8>>> = OnceLock::new();

const APP_SUPPORT_MIGRATION_VERSION: u32 = 1;
const APP_SUPPORT_MIGRATION_STATE_FILE: &str = "app_support_migration_v1.json";
const ADMIN_WORKSPACE_GUARD_FILE: &str = "admin_workspace_access_guard.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct AdminWorkspaceGuard {
    workspace_id: String,
    previous_vault_id: Option<String>,
    activated_at: i64,
    #[serde(default)]
    created_local_vault: bool,
}

fn admin_workspace_guard_path(app_handle: &AppHandle) -> Result<PathBuf, String> {
    Ok(resolve_base_app_data_dir(app_handle)?.join(ADMIN_WORKSPACE_GUARD_FILE))
}

fn persist_admin_workspace_guard(
    app_handle: &AppHandle,
    guard: &AdminWorkspaceGuard,
) -> Result<(), String> {
    let path = admin_workspace_guard_path(app_handle)?;
    let serialized = serde_json::to_vec_pretty(guard).map_err(|error| error.to_string())?;
    std::fs::write(path, serialized).map_err(|error| error.to_string())
}

fn restore_admin_workspace_guard(app_handle: &AppHandle, state: &AppState) {
    let guard = admin_workspace_guard_path(app_handle)
        .ok()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<AdminWorkspaceGuard>(&bytes).ok())
        .filter(|guard| !guard.workspace_id.trim().is_empty());

    if let Some(guard) = guard {
        tracing::warn!(
            workspace_id = %guard.workspace_id,
            "Restored persistent super-admin read-only guard before background services started"
        );
        if let Ok(mut current) = state.admin_workspace_guard.lock() {
            *current = Some(guard);
        }
    }
}

fn clear_admin_workspace_guard_file(app_handle: &AppHandle) -> Result<(), String> {
    let path = admin_workspace_guard_path(app_handle)?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn active_admin_workspace_id(app_handle: &AppHandle) -> Option<String> {
    app_handle
        .try_state::<AppState>()
        .and_then(|state| state.admin_workspace_guard.lock().ok()?.clone())
        .map(|guard| guard.workspace_id)
}

pub(crate) fn ensure_admin_workspace_writes_disabled(
    app_handle: &AppHandle,
    operation: &str,
) -> Result<(), String> {
    if let Some(workspace_id) = active_admin_workspace_id(app_handle) {
        tracing::error!(
            workspace_id = %workspace_id,
            operation,
            "Blocked outbound write during super-admin workspace access"
        );
        return Err(format!(
            "Super-admin workspace access is read-only; blocked {operation}"
        ));
    }
    Ok(())
}

fn tray_meetings_cache() -> &'static Mutex<Vec<oauth::CalendarEvent>> {
    TRAY_MEETINGS_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn webview_health_failures() -> &'static Mutex<HashMap<String, u8>> {
    WEBVIEW_HEALTH_FAILURES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppSupportMigrationState {
    version: u32,
    status: String,
    completed_at_unix: i64,
    sources: Vec<String>,
    moved_entries: u64,
    skipped_conflicts: u64,
    errors: Vec<String>,
    telemetry_sent: bool,
}

#[derive(Default)]
struct MigrationStats {
    moved_entries: u64,
    skipped_conflicts: u64,
    errors: Vec<String>,
}

fn current_unix_timestamp() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn migration_state_path(base_dir: &Path) -> PathBuf {
    base_dir.join(APP_SUPPORT_MIGRATION_STATE_FILE)
}

fn save_migration_state(base_dir: &Path, state: &AppSupportMigrationState) -> Result<(), String> {
    let path = migration_state_path(base_dir);
    let json = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

fn load_migration_state(base_dir: &Path) -> Option<AppSupportMigrationState> {
    let path = migration_state_path(base_dir);
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice::<AppSupportMigrationState>(&bytes).ok()
}

fn move_path_fallback_copy(source: &Path, destination: &Path) -> Result<(), String> {
    match std::fs::rename(source, destination) {
        Ok(()) => return Ok(()),
        Err(_) => {}
    }

    let metadata = std::fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err(format!(
            "Skipping symlink during migration: {}",
            source.display()
        ));
    }

    if metadata.is_dir() {
        std::fs::create_dir_all(destination).map_err(|e| e.to_string())?;
        let entries = std::fs::read_dir(source).map_err(|e| e.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let child_source = entry.path();
            let child_destination = destination.join(entry.file_name());
            move_path_fallback_copy(&child_source, &child_destination)?;
        }
        std::fs::remove_dir(source).map_err(|e| e.to_string())?;
    } else {
        std::fs::copy(source, destination).map_err(|e| e.to_string())?;
        std::fs::remove_file(source).map_err(|e| e.to_string())?;
    }

    Ok(())
}

fn merge_legacy_dir_into_ida(source_dir: &Path, target_dir: &Path, stats: &mut MigrationStats) {
    let entries = match std::fs::read_dir(source_dir) {
        Ok(entries) => entries,
        Err(err) => {
            stats.errors.push(format!(
                "Failed reading legacy directory {}: {}",
                source_dir.display(),
                err
            ));
            return;
        }
    };

    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                stats
                    .errors
                    .push(format!("Failed reading legacy entry: {}", err));
                continue;
            }
        };

        let source_path = entry.path();
        let target_path = target_dir.join(entry.file_name());

        if target_path.exists() {
            let src_is_dir = source_path.is_dir();
            let dst_is_dir = target_path.is_dir();
            if src_is_dir && dst_is_dir {
                merge_legacy_dir_into_ida(&source_path, &target_path, stats);
                if let Err(err) = std::fs::remove_dir(&source_path) {
                    if err.kind() != std::io::ErrorKind::DirectoryNotEmpty {
                        stats.errors.push(format!(
                            "Failed cleaning legacy directory {}: {}",
                            source_path.display(),
                            err
                        ));
                    }
                }
            } else {
                stats.skipped_conflicts += 1;
            }
            continue;
        }

        match move_path_fallback_copy(&source_path, &target_path) {
            Ok(()) => stats.moved_entries += 1,
            Err(err) => stats.errors.push(format!(
                "Failed moving {} to {}: {}",
                source_path.display(),
                target_path.display(),
                err
            )),
        }
    }
}

#[cfg(target_os = "macos")]
fn candidate_legacy_dirs(app_handle: &AppHandle, base_dir: &Path) -> Vec<PathBuf> {
    let Some(app_support_root) = base_dir.parent() else {
        return Vec::new();
    };

    let mut unique = std::collections::HashSet::new();
    let mut dirs = Vec::new();

    if let Ok(legacy) = app_handle.path().app_data_dir() {
        if legacy != base_dir && legacy.exists() {
            let key = legacy.to_string_lossy().to_string();
            if unique.insert(key) {
                dirs.push(legacy);
            }
        }
    }

    let lowercase_ida = app_support_root.join("ida");
    if lowercase_ida.exists() {
        let key = lowercase_ida.to_string_lossy().to_string();
        if unique.insert(key) {
            dirs.push(lowercase_ida);
        }
    }

    if let Ok(entries) = std::fs::read_dir(app_support_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || path == base_dir {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("com.ida.") {
                continue;
            }
            let key = path.to_string_lossy().to_string();
            if unique.insert(key) {
                dirs.push(path);
            }
        }
    }

    dirs.sort();
    dirs
}

#[cfg(target_os = "macos")]
fn migrate_legacy_app_support_data(app_handle: &AppHandle, base_dir: &Path) {
    if load_migration_state(base_dir)
        .map(|s| s.version == APP_SUPPORT_MIGRATION_VERSION)
        .unwrap_or(false)
    {
        return;
    }

    let legacy_dirs = candidate_legacy_dirs(app_handle, base_dir);
    let mut stats = MigrationStats::default();
    let mut source_labels = Vec::new();

    for legacy_dir in legacy_dirs {
        source_labels.push(legacy_dir.to_string_lossy().to_string());
        merge_legacy_dir_into_ida(&legacy_dir, base_dir, &mut stats);
        let _ = std::fs::remove_dir(&legacy_dir);
    }

    let status = if stats.errors.is_empty() {
        if source_labels.is_empty() {
            "no_legacy_data"
        } else if stats.skipped_conflicts > 0 {
            "migrated_with_conflicts"
        } else {
            "migrated"
        }
    } else if source_labels.is_empty() {
        "no_legacy_data"
    } else {
        "partial_migration"
    };

    let mut state = AppSupportMigrationState {
        version: APP_SUPPORT_MIGRATION_VERSION,
        status: status.to_string(),
        completed_at_unix: current_unix_timestamp(),
        sources: source_labels,
        moved_entries: stats.moved_entries,
        skipped_conflicts: stats.skipped_conflicts,
        errors: stats.errors,
        telemetry_sent: false,
    };

    if let Err(err) = save_migration_state(base_dir, &state) {
        warn!(error = %err, "Failed to save app support migration state");
    }

    let app_handle_clone = app_handle.clone();
    let telemetry_payload = serde_json::json!({
        "version": state.version,
        "status": state.status,
        "sources_count": state.sources.len(),
        "moved_entries": state.moved_entries,
        "skipped_conflicts": state.skipped_conflicts,
        "error_count": state.errors.len(),
    });
    tauri::async_runtime::spawn(async move {
        let _ = telemetry::TelemetryTracker::track_event(
            &app_handle_clone,
            "app_support_migration_v1",
            Some(telemetry_payload),
        )
        .await;
    });

    state.telemetry_sent = true;
    if let Err(err) = save_migration_state(base_dir, &state) {
        warn!(error = %err, "Failed to update app support migration telemetry flag");
    }
}

fn resolve_base_app_data_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let home_dir = app_handle.path().home_dir().map_err(|e| e.to_string())?;
        let base_dir = home_dir.join("Library/Application Support/Ida");

        std::fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;
        migrate_legacy_app_support_data(app_handle, &base_dir);
        Ok(base_dir)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let base_dir = app_handle
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;
        Ok(base_dir)
    }
}

pub(crate) fn get_base_app_data_dir(app_handle: &AppHandle) -> Option<PathBuf> {
    resolve_base_app_data_dir(app_handle).ok()
}

fn emit_accounts_updated(app_handle: &AppHandle) {
    sync_events::emit_accounts_updated(app_handle);
}

fn emit_sessions_updated(app_handle: &AppHandle) {
    sync_events::emit_sessions_updated(app_handle);
}

fn emit_event_all_windows<T>(app_handle: &AppHandle, event: &str, payload: T)
where
    T: Serialize + Clone,
{
    sync_events::emit_event_all_windows(app_handle, event, payload);
}

fn emit_unit_event_all_windows(app_handle: &AppHandle, event: &str) {
    sync_events::emit_unit_event_all_windows(app_handle, event);
}

fn format_tray_meetings_heading_label(label: &str) -> String {
    // Tauri doesn't expose true macOS NSMenu section header styling (attributed
    // titles / small-caps / vibrancy). A disabled item with dividers reads best.
    format!("— {label} —")
}

fn parse_calendar_event_datetime_local(value: &str) -> Option<chrono::DateTime<chrono::Local>> {
    use chrono::{Local, NaiveDate, NaiveDateTime, TimeZone};

    // Typical Google `dateTime`: RFC3339 with offset/Z.
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(dt.with_timezone(&Local));
    }

    // Some providers (or older cached data) may omit the timezone.
    // Try parsing a naive datetime and assume it's local.
    if let Ok(naive) = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S"))
    {
        return Local.from_local_datetime(&naive).single();
    }

    // All-day events can come through as `YYYY-MM-DD`.
    if let Ok(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        let naive = date.and_hms_opt(0, 0, 0)?;
        return Local.from_local_datetime(&naive).single();
    }

    None
}

fn parse_calendar_event_datetime_local_fallback(
    value: &str,
) -> Option<chrono::DateTime<chrono::Local>> {
    use chrono::{Local, NaiveDate, TimeZone};

    if let Some(dt) = parse_calendar_event_datetime_local(value) {
        return Some(dt);
    }

    // Last-resort: accept a YYYY-MM-DD prefix so we don't drop tray meetings
    // if the upstream string format changes.
    let date_prefix = value.get(0..10)?;
    let date = NaiveDate::parse_from_str(date_prefix, "%Y-%m-%d").ok()?;
    let naive = date.and_hms_opt(0, 0, 0)?;
    Local.from_local_datetime(&naive).single()
}

fn email_domain_lower(email: &str) -> Option<String> {
    let trimmed = email.trim();
    let (_, domain) = trimmed.split_once('@')?;
    let domain = domain.trim();
    if domain.is_empty() {
        return None;
    }
    Some(domain.to_ascii_lowercase())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MeetingClass {
    Internal,
    Partner,
    External,
}

impl MeetingClass {
    fn as_str(self) -> &'static str {
        match self {
            MeetingClass::Internal => "internal",
            MeetingClass::Partner => "partner",
            MeetingClass::External => "external",
        }
    }
}

fn normalize_partner_domain(value: &str) -> Option<String> {
    let mut normalized = value.trim().to_ascii_lowercase();
    if normalized.starts_with("http://") {
        normalized = normalized.trim_start_matches("http://").to_string();
    } else if normalized.starts_with("https://") {
        normalized = normalized.trim_start_matches("https://").to_string();
    }
    if normalized.starts_with("www.") {
        normalized = normalized.trim_start_matches("www.").to_string();
    }
    if let Some((domain, _)) = normalized.split_once('/') {
        normalized = domain.to_string();
    }
    if normalized.contains('.') && !normalized.is_empty() {
        Some(normalized)
    } else {
        None
    }
}

fn normalize_partner_domains(values: &[String]) -> Vec<String> {
    let mut domains = Vec::new();
    for value in values {
        if let Some(domain) = normalize_partner_domain(value) {
            if !domains.contains(&domain) {
                domains.push(domain);
            }
        }
    }
    domains
}

fn normalize_ignored_domains(values: &[String]) -> Vec<String> {
    let mut domains = ida_shared::types::DEFAULT_CALENDAR_IGNORED_DOMAINS
        .iter()
        .filter_map(|domain| normalize_partner_domain(domain))
        .collect::<Vec<_>>();
    for value in values {
        if let Some(domain) = normalize_partner_domain(value) {
            if !domains.contains(&domain) {
                domains.push(domain);
            }
        }
    }
    domains
}

fn domain_matches_partner_domains(domain: &str, partner_domains: &[String]) -> bool {
    let Some(normalized) = normalize_partner_domain(domain) else {
        return false;
    };
    partner_domains.iter().any(|partner_domain| {
        normalized == *partner_domain || normalized.ends_with(&format!(".{}", partner_domain))
    })
}

fn domain_matches_ignored_domains(domain: &str, ignored_domains: &[String]) -> bool {
    domain_matches_partner_domains(domain, ignored_domains)
}

fn event_matches_ignored_domain_rules(
    event: &oauth::CalendarEvent,
    owner_email: &str,
    ignored_domains: &[String],
) -> bool {
    let Some(owner_domain) = email_domain_lower(owner_email) else {
        return false;
    };

    let mut saw_non_owner_domain = false;
    for attendee in &event.attendees {
        let Some(domain) = email_domain_lower(&attendee.email) else {
            continue;
        };
        if domain == owner_domain || is_domain_denied_for_auto_account(&domain) {
            continue;
        }

        saw_non_owner_domain = true;
        if !domain_matches_ignored_domains(&domain, ignored_domains) {
            return false;
        }
    }

    saw_non_owner_domain
}

async fn compute_tray_meetings(app_handle: AppHandle) -> (String, Vec<oauth::CalendarEvent>) {
    use chrono::Timelike;

    let now_local = chrono::Local::now();
    // Consider it "later in the evening" after 6pm local time.
    // Prefer tomorrow then, but don't show an empty list if tomorrow has none.
    let prefer_tomorrow = now_local.hour() >= 18;
    let today = now_local.date_naive();
    let tomorrow = today + chrono::Duration::days(1);

    match oauth::get_calendar_events_for_tray(app_handle, Some(20)).await {
        Ok(events) => {
            let mut today_remaining: Vec<(chrono::DateTime<chrono::Local>, oauth::CalendarEvent)> =
                Vec::new();
            let mut tomorrow_items: Vec<(chrono::DateTime<chrono::Local>, oauth::CalendarEvent)> =
                Vec::new();

            for event in events {
                let Some(start) = parse_calendar_event_datetime_local_fallback(&event.start) else {
                    continue;
                };

                let date = start.date_naive();
                if date == today {
                    // "Remaining today" means upcoming or currently in-progress.
                    // Prefer end>=now when we can parse it; otherwise use a small grace window.
                    let include = match parse_calendar_event_datetime_local(&event.end) {
                        Some(end) => end >= now_local - chrono::Duration::minutes(1),
                        None => match parse_calendar_event_datetime_local_fallback(&event.end) {
                            Some(end) => end >= now_local - chrono::Duration::minutes(1),
                            None => start >= now_local - chrono::Duration::minutes(10),
                        },
                    };
                    if include {
                        today_remaining.push((start, event));
                    }
                } else if date == tomorrow {
                    tomorrow_items.push((start, event));
                }
            }

            today_remaining.sort_by_key(|(dt, _)| *dt);
            tomorrow_items.sort_by_key(|(dt, _)| *dt);

            // Selection rules:
            // - Prefer tomorrow after 6pm.
            // - If today has no remaining meetings but tomorrow does, show tomorrow.
            // - Never show an empty list if the other bucket has items.
            let (label, chosen) = if prefer_tomorrow {
                if !tomorrow_items.is_empty() {
                    ("Tomorrow's Meetings", tomorrow_items)
                } else {
                    ("Today's Meetings", today_remaining)
                }
            } else if !today_remaining.is_empty() {
                ("Today's Meetings", today_remaining)
            } else {
                ("Tomorrow's Meetings", tomorrow_items)
            };

            (
                label.to_string(),
                chosen.into_iter().map(|(_, e)| e).collect::<Vec<_>>(),
            )
        }
        Err(_) => {
            let label = if prefer_tomorrow {
                "Tomorrow's Meetings"
            } else {
                "Today's Meetings"
            }
            .to_string();
            (label, Vec::new())
        }
    }
}

fn tray_meetings_heading_for_now() -> String {
    // Loading placeholder label. Avoid “Today vs Tomorrow” because the final
    // selection depends on remaining meetings.
    "Meetings".to_string()
}

fn build_tray_menu_from_meetings(
    app_handle: &AppHandle,
    meetings_heading_label: String,
    meetings_for_day: Vec<oauth::CalendarEvent>,
) -> Result<Menu<Wry>, String> {
    let new_session_i = MenuItem::with_id(
        app_handle,
        "tray-new-session",
        "New Session",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let start_recording_i = MenuItem::with_id(
        app_handle,
        "tray-start-recording",
        "Start Recording",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let close_i = MenuItem::with_id(app_handle, "tray-close", "Close", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let separator = PredefinedMenuItem::separator(app_handle).map_err(|e| e.to_string())?;
    let quit_completely_i = MenuItem::with_id(
        app_handle,
        "tray-quit-completely",
        "Quit Completely",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let tray_meetings_heading_i = MenuItem::with_id(
        app_handle,
        "tray-meetings-heading",
        format_tray_meetings_heading_label(&meetings_heading_label),
        false,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let tray_meetings_separator_i =
        PredefinedMenuItem::separator(app_handle).map_err(|e| e.to_string())?;

    let mut tray_meeting_items: Vec<MenuItem<Wry>> = Vec::new();
    if meetings_for_day.is_empty() {
        // Clear cache so stale items can't be clicked.
        if let Ok(mut guard) = tray_meetings_cache().lock() {
            guard.clear();
        }
        tray_meeting_items.push(
            MenuItem::with_id(
                app_handle,
                "tray-meeting-empty",
                "No meetings",
                false,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?,
        );
    } else {
        let limited_events = meetings_for_day.into_iter().take(10).collect::<Vec<_>>();

        if let Ok(mut guard) = tray_meetings_cache().lock() {
            *guard = limited_events.clone();
        }

        for (idx, event) in limited_events.iter().enumerate() {
            let is_all_day = !event.start.contains('T')
                && chrono::NaiveDate::parse_from_str(&event.start, "%Y-%m-%d").is_ok();
            let time_prefix = if is_all_day {
                "All day".to_string()
            } else {
                match parse_calendar_event_datetime_local_fallback(&event.start) {
                    Some(dt) => dt.format("%-I:%M %p").to_string(),
                    None => "?".to_string(),
                }
            };
            let title = format!("{}  {}", time_prefix, event.summary);

            tray_meeting_items.push(
                MenuItem::with_id(
                    app_handle,
                    format!("tray-meeting-{}", idx),
                    title,
                    true,
                    None::<&str>,
                )
                .map_err(|e| e.to_string())?,
            );
        }
    }

    let mut menu_items: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = Vec::new();
    menu_items.push(&tray_meetings_heading_i);
    for item in &tray_meeting_items {
        menu_items.push(item);
    }
    menu_items.push(&tray_meetings_separator_i);
    menu_items.push(&new_session_i);
    menu_items.push(&start_recording_i);
    menu_items.push(&close_i);
    menu_items.push(&separator);
    menu_items.push(&quit_completely_i);

    Menu::with_items(app_handle, &menu_items).map_err(|e| e.to_string())
}

fn build_tray_menu_loading(
    app_handle: &AppHandle,
    meetings_heading_label: String,
) -> Result<Menu<Wry>, String> {
    let new_session_i = MenuItem::with_id(
        app_handle,
        "tray-new-session",
        "New Session",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let start_recording_i = MenuItem::with_id(
        app_handle,
        "tray-start-recording",
        "Start Recording",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let close_i = MenuItem::with_id(app_handle, "tray-close", "Close", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let separator = PredefinedMenuItem::separator(app_handle).map_err(|e| e.to_string())?;
    let quit_completely_i = MenuItem::with_id(
        app_handle,
        "tray-quit-completely",
        "Quit Completely",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let tray_meetings_heading_i = MenuItem::with_id(
        app_handle,
        "tray-meetings-heading",
        format_tray_meetings_heading_label(&meetings_heading_label),
        false,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let tray_meetings_separator_i =
        PredefinedMenuItem::separator(app_handle).map_err(|e| e.to_string())?;
    let loading_i = MenuItem::with_id(
        app_handle,
        "tray-meeting-loading",
        "Loading…",
        false,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    // Clear cache so stale items can't be clicked while loading.
    if let Ok(mut guard) = tray_meetings_cache().lock() {
        guard.clear();
    }

    let mut menu_items: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = Vec::new();
    menu_items.push(&tray_meetings_heading_i);
    menu_items.push(&loading_i);
    menu_items.push(&tray_meetings_separator_i);
    menu_items.push(&new_session_i);
    menu_items.push(&start_recording_i);
    menu_items.push(&close_i);
    menu_items.push(&separator);
    menu_items.push(&quit_completely_i);

    Menu::with_items(app_handle, &menu_items).map_err(|e| e.to_string())
}

async fn open_or_create_session_for_calendar_event(
    app_handle: AppHandle,
    event: oauth::CalendarEvent,
) -> Result<String, String> {
    let state = app_handle.state::<AppState>();
    let owner_email = get_active_profile_email(&app_handle);

    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let (internal_domains, partner_domains, ignored_domains) = state
        .vault_manager
        .lock()
        .ok()
        .and_then(|manager_guard| {
            manager_guard
                .as_ref()
                .and_then(|manager| manager.get_workspace_config().ok())
        })
        .map(|workspace| {
            (
                normalize_partner_domains(&workspace.calendar_domain_rules.internal_domains),
                normalize_partner_domains(&workspace.calendar_domain_rules.partner_domains),
                normalize_ignored_domains(&workspace.calendar_domain_rules.ignored_domains),
            )
        })
        .unwrap_or_default();
    let event_start = event.start.clone();
    if let Some(email) = owner_email.as_deref() {
        if event_matches_ignored_domain_rules(&event, email, &ignored_domains) {
            return Err("Calendar event is ignored by workspace domain rules".to_string());
        }
    }
    let meeting_class = owner_email.as_deref().and_then(|email| {
        classify_event_meeting_class(
            &event,
            email,
            &internal_domains,
            &partner_domains,
            &ignored_domains,
        )
    });
    let metadata = serde_json::json!({
        "startTime": event_start,
    })
    .to_string();

    let (session_id, session_obj) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let (id, _) = db
            .create_or_get_session_for_calendar_event(
                &event.id,
                Some(event.summary.clone()),
                Some(metadata),
                owner_email.as_deref(),
                &active_vault_id,
                Some(&event.summary),
                Some(&event.start),
                Some(&event.end),
                Some("confirmed"),
                meeting_class.map(MeetingClass::as_str),
            )
            .map_err(|e| format!("Failed to create session: {}", e))?;

        db.set_session_vault_id(&id, Some(&active_vault_id))
            .map_err(|e| format!("Failed to scope session to workspace: {}", e))?;

        let session = db
            .get_session(&id)
            .map_err(|e| format!("Failed to get session: {}", e))?;

        (id, session)
    };

    let session_vault_id = session_obj
        .vault_id
        .clone()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Session is not linked to a workspace".to_string())?;

    // Store current session ID (best-effort; frontend will also set it when switching).
    if let Ok(mut current) = state.current_session_id.lock() {
        *current = Some(session_id.clone());
    }

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Create,
        id: session_obj.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_obj.account_id.clone(),
            owner_email: session_obj.owner_email.clone(),
            title: session_obj.title.clone(),
            slug: None,
            created_at: session_obj.created_at,
            ended_at: session_obj.ended_at,
            total_duration: session_obj.total_duration,
            metadata: session_obj.metadata.clone(),
            calendar_event_id: session_obj.calendar_event_id.clone(),
            calendar_event_status: session_obj.calendar_event_status.clone(),
            calendar_event_summary: session_obj.calendar_event_summary.clone(),
            calendar_event_start: session_obj.calendar_event_start.clone(),
            calendar_event_end: session_obj.calendar_event_end.clone(),
            meeting_class: session_obj.meeting_class.clone(),
            vault_id: session_vault_id,
            updated_at: session_obj.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    // Preserve parent-before-child ordering for callers that immediately save
    // a session note after creating the session. The send may still queue while
    // offline, but it is durably ordered before this command returns.
    if let Err(error) = realtime::send_mutation(&app_handle, mutation).await {
        tracing::warn!(%error, %session_id, "Failed to enqueue created session mutation");
    }

    // Notify UI
    emit_sessions_updated(&app_handle);
    let _ = app_handle.emit("data-saved", ());

    Ok(session_id)
}

pub(crate) fn refresh_tray_menu(app_handle: AppHandle) {
    // Update immediately with a placeholder so profile switches are visible even
    // if fetching calendar events takes time.
    {
        let app_handle_for_loading = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            if let Some(tray) = app_handle_for_loading.tray_by_id("main-tray") {
                if let Ok(menu) = build_tray_menu_loading(
                    &app_handle_for_loading,
                    tray_meetings_heading_for_now(),
                ) {
                    let _ = tray.set_menu(Some(menu));
                }
            }
        });
    }

    tauri::async_runtime::spawn(async move {
        let (heading, meetings) = compute_tray_meetings(app_handle.clone()).await;

        let app_handle_for_menu = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            let menu = match build_tray_menu_from_meetings(&app_handle_for_menu, heading, meetings)
            {
                Ok(menu) => menu,
                Err(err) => {
                    tracing::warn!(error = %err, "Failed to rebuild tray menu");
                    return;
                }
            };

            if let Some(tray) = app_handle_for_menu.tray_by_id("main-tray") {
                if let Err(err) = tray.set_menu(Some(menu)) {
                    tracing::warn!(error = %err, "Failed to set tray menu");
                }
            }
        });
    });
}

fn normalize_text_for_similarity(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
}

/// Calculate simple similarity between two strings (Jaccard similarity of words)
fn similarity(s1: &str, s2: &str) -> f32 {
    if s1.is_empty() || s2.is_empty() {
        return 0.0;
    }

    let normalized_1 = normalize_text_for_similarity(s1);
    let normalized_2 = normalize_text_for_similarity(s2);

    let words1: std::collections::HashSet<String> = normalized_1
        .split_whitespace()
        .map(|token| token.to_string())
        .collect();
    let words2: std::collections::HashSet<String> = normalized_2
        .split_whitespace()
        .map(|token| token.to_string())
        .collect();

    let intersection = words1.intersection(&words2).count();
    let union = words1.union(&words2).count();

    if union == 0 {
        0.0
    } else {
        intersection as f32 / union as f32
    }
}

fn build_recommendation_signature(rec: &recommendations::Recommendation) -> String {
    let mut parts: Vec<String> = rec
        .sources
        .iter()
        .take(3)
        .map(|source| {
            format!(
                "{}|{}",
                source.title.trim().to_ascii_lowercase(),
                source.heading.trim().to_ascii_lowercase()
            )
        })
        .collect();

    if parts.is_empty() {
        return String::new();
    }

    parts.sort();
    parts.join("||")
}

const RECOMMENDATION_TRANSCRIPT_WINDOW_WORDS: usize = 180;

fn clip_transcript_for_recommendations(full_transcript: &str) -> String {
    let words: Vec<&str> = full_transcript.split_whitespace().collect();
    let start = words
        .len()
        .saturating_sub(RECOMMENDATION_TRANSCRIPT_WINDOW_WORDS);
    words[start..].join(" ")
}

fn try_acquire_recommendation_slot(flag: &Arc<AtomicBool>) -> bool {
    flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}

struct RecommendationInFlightGuard {
    flag: Arc<AtomicBool>,
}

impl RecommendationInFlightGuard {
    fn new(flag: Arc<AtomicBool>) -> Self {
        Self { flag }
    }
}

impl Drop for RecommendationInFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

fn normalize_image_url_candidate(candidate: &str) -> Option<String> {
    let trimmed = candidate
        .trim()
        .trim_matches(|c: char| matches!(c, ')' | ']' | '}' | ',' | '.' | ';' | '"' | '\''));

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        if trimmed.contains("/uploads/u/")
            || trimmed.contains("/u/")
            || (trimmed.contains("/workspace/") && trimmed.contains("/images/"))
        {
            return Some(trimmed.to_string());
        }
    }

    None
}

fn collect_user_image_urls_from_json(
    value: &serde_json::Value,
    out: &mut std::collections::HashSet<String>,
) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, value) in map {
                if key == "src" {
                    if let serde_json::Value::String(src) = value {
                        if let Some(url) = normalize_image_url_candidate(src) {
                            out.insert(url);
                        }
                    }
                }
                collect_user_image_urls_from_json(value, out);
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_user_image_urls_from_json(item, out);
            }
        }
        serde_json::Value::String(text) => {
            if let Some(url) = normalize_image_url_candidate(text) {
                out.insert(url);
            }
        }
        _ => {}
    }
}

fn extract_uploaded_note_image_urls(content: &str) -> std::collections::HashSet<String> {
    let mut urls = std::collections::HashSet::new();

    if let Ok(json) = serde_json::from_str::<serde_json::Value>(content) {
        collect_user_image_urls_from_json(&json, &mut urls);
    }

    for token in content.split(|c: char| {
        c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']')
    }) {
        if let Some(url) = normalize_image_url_candidate(token) {
            urls.insert(url);
        }
    }

    urls
}

fn compute_removed_note_image_urls(
    old_content: Option<&str>,
    new_content: &str,
) -> std::collections::HashSet<String> {
    let old_urls = old_content
        .map(extract_uploaded_note_image_urls)
        .unwrap_or_default();
    if old_urls.is_empty() {
        return std::collections::HashSet::new();
    }

    let new_urls = extract_uploaded_note_image_urls(new_content);
    old_urls.difference(&new_urls).cloned().collect()
}

fn private_object_workspace_id(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let mut segments = parsed.path_segments()?;
    while let Some(segment) = segments.next() {
        if segment == "workspace" {
            return segments
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
        }
    }
    None
}

async fn purge_unreferenced_note_images(
    app_handle: &tauri::AppHandle,
    state: &AppState,
    candidate_urls: std::collections::HashSet<String>,
    exclude_session_note_id: Option<String>,
    exclude_account_note_id: Option<String>,
) {
    if candidate_urls.is_empty() {
        return;
    }

    let urls_to_delete = {
        let db_guard = match state.session_db.lock() {
            Ok(guard) => guard,
            Err(err) => {
                warn!(error = %err, "Failed to lock session db for image purge");
                return;
            }
        };
        let Some(db) = db_guard.as_ref() else {
            return;
        };

        candidate_urls
            .into_iter()
            .filter_map(|url| {
                match db.is_note_image_url_referenced(
                    &url,
                    exclude_session_note_id.as_deref(),
                    exclude_account_note_id.as_deref(),
                ) {
                    Ok(false) => Some(url),
                    Ok(true) => None,
                    Err(err) => {
                        warn!(error = %err, image_url = %url, "Failed checking note image references");
                        None
                    }
                }
            })
            .collect::<Vec<_>>()
    };

    if urls_to_delete.is_empty() {
        return;
    }

    let access_token = match sync::CloudSyncClient::get_valid_access_token(app_handle).await {
        Ok(token) => token,
        Err(err) => {
            warn!(error = %err, "Skipping note image purge: no valid cloud auth");
            return;
        }
    };

    let mut urls_by_workspace = std::collections::BTreeMap::<String, Vec<String>>::new();
    for url in urls_to_delete {
        if let Some(vault_id) = private_object_workspace_id(&url) {
            urls_by_workspace.entry(vault_id).or_default().push(url);
        }
    }

    let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
    for (vault_id, urls) in urls_by_workspace {
        if let Err(err) = client
            .delete_note_images(&access_token, &vault_id, &urls)
            .await
        {
            warn!(error = %err, %vault_id, "Failed deleting unreferenced note images from cloud");
        }
    }
}

#[allow(dead_code)]
fn get_active_app_data_dir(app_handle: &AppHandle) -> Option<PathBuf> {
    get_base_app_data_dir(app_handle).map(|base| profiles::resolve_active_profile_dir(&base))
}

fn get_workspace_app_data_dir(app_handle: &AppHandle) -> Option<PathBuf> {
    get_base_app_data_dir(app_handle).map(|base| profiles::shared_workspace_dir(&base))
}

fn get_active_profile_email(app_handle: &AppHandle) -> Option<String> {
    get_base_app_data_dir(app_handle)
        .and_then(|base| profiles::load_active_profile(&base))
        .map(|profile| profile.email)
}

fn get_active_workspace_vault_ids(state: &AppState) -> Option<std::collections::HashSet<String>> {
    let manager_guard = state.vault_manager.lock().ok()?;
    let manager = manager_guard.as_ref()?;

    let workspace_config = manager.get_workspace_config().ok()?;
    if workspace_config.active_vaults.is_empty() {
        return Some(std::collections::HashSet::new());
    }
    Some(
        workspace_config
            .active_vaults
            .into_iter()
            .map(|vault| vault.vault_id)
            .collect::<std::collections::HashSet<_>>(),
    )
}

fn require_active_workspace_vault_ids(
    state: &AppState,
) -> Result<std::collections::HashSet<String>, String> {
    let active = get_active_workspace_vault_ids(state)
        .ok_or_else(|| "Workspace not initialized".to_string())?;
    if active.is_empty() {
        return Err("No active workspace. Please create or join one.".to_string());
    }
    Ok(active)
}

fn require_primary_active_workspace_vault_id(state: &AppState) -> Result<String, String> {
    get_primary_active_workspace_vault_id(state)
        .ok_or_else(|| "No active workspace. Please create or join one.".to_string())
}

fn ensure_account_in_active_workspace(
    state: &AppState,
    db: &sessions::SessionDB,
    account_id: &str,
) -> Result<(), String> {
    let Some(active_vault_ids) = get_active_workspace_vault_ids(state) else {
        return Ok(());
    };

    let account = db
        .get_account(account_id)
        .map_err(|e| format!("Failed to get account: {}", e))?;
    let vault_id = account
        .vault_id
        .ok_or_else(|| "Account is not linked to a workspace".to_string())?;

    if !active_vault_ids.contains(&vault_id) {
        return Err("Account is not in the active workspace".to_string());
    }
    Ok(())
}

fn ensure_task_in_active_workspace(
    state: &AppState,
    task: &sessions::AccountTask,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(state)?;
    let vault_id = task
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Task is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(vault_id) {
        return Err("Task is not in the active workspace".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
struct SoftDeleteManifest {
    vault_id: String,
    purge_after: i64,
}

fn purge_expired_soft_deleted_workspaces(
    state: &AppState,
    app_handle: &AppHandle,
) -> Result<(), String> {
    let app_data_dir = get_workspace_app_data_dir(app_handle)
        .ok_or_else(|| "Failed to resolve app data directory".to_string())?;
    let trash_root = app_data_dir.join("workspace_trash");

    if !trash_root.exists() {
        return Ok(());
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs() as i64;

    let entries = std::fs::read_dir(&trash_root).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }

        let manifest_path = path.join("soft-delete.json");
        if !manifest_path.exists() {
            continue;
        }

        let manifest = match std::fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SoftDeleteManifest>(&raw).ok())
        {
            Some(manifest) => manifest,
            None => continue,
        };

        if manifest.purge_after > now {
            continue;
        }

        {
            let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
            let db = db_guard
                .as_ref()
                .ok_or_else(|| "Session DB not initialized".to_string())?;
            db.delete_sessions_by_vault_id(&manifest.vault_id)
                .map_err(|e| format!("Failed to purge expired workspace sessions: {}", e))?;
        }

        std::fs::remove_dir_all(&path)
            .map_err(|e| format!("Failed to remove expired workspace trash: {}", e))?;
    }

    Ok(())
}

fn get_primary_active_workspace_vault_id(state: &AppState) -> Option<String> {
    let manager_guard = state.vault_manager.lock().ok()?;
    let manager = manager_guard.as_ref()?;
    let workspace_config = manager.get_workspace_config().ok()?;
    workspace_config
        .active_vaults
        .first()
        .map(|vault| vault.vault_id.clone())
}

fn apply_calendar_sync_build_default(sync_settings: &mut vaults::SyncSettings) -> bool {
    if sync_settings.calendar_sync_explicitly_set {
        return false;
    }

    let default_enabled = db_config::default_calendar_sync_enabled();
    if sync_settings.calendar_sync_enabled == default_enabled {
        return false;
    }

    sync_settings.calendar_sync_enabled = default_enabled;
    true
}

fn ensure_calendar_sync_build_default_for_bootstrap(app_handle: &AppHandle) {
    let app_state = app_handle.state::<AppState>();

    let next_enabled = if let Ok(manager_guard) = app_state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(mut sync_settings) = manager.get_sync_settings() {
                if apply_calendar_sync_build_default(&mut sync_settings) {
                    let next_enabled = sync_settings.calendar_sync_enabled;
                    let _ = manager.update_sync_settings(sync_settings);
                    Some(next_enabled)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    if let Some(enabled) = next_enabled {
        if let Some(sync_state) = app_handle.try_state::<sync::SyncManagerState>() {
            sync_state
                .calendar_sync_enabled
                .store(enabled, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

async fn load_terms_for_active_vault(app_handle: &AppHandle, state: &AppState) {
    let active_vault_id = get_primary_active_workspace_vault_id(state);
    acronyms::set_active_vault(active_vault_id.clone());
    vocabulary::set_active_vault(active_vault_id.clone());

    if let Some(workspace_dir) = get_workspace_app_data_dir(app_handle) {
        let vault_id = active_vault_id.as_deref();

        if let Err(e) = acronyms::init_acronyms_for_vault(&workspace_dir, vault_id).await {
            tracing::warn!(error = %e, vault_id = ?active_vault_id, "Failed to load vault-scoped acronyms");
        }

        if let Err(e) = vocabulary::init_vocabulary_for_vault(&workspace_dir, vault_id).await {
            tracing::warn!(error = %e, vault_id = ?active_vault_id, "Failed to load vault-scoped vocabulary");
        }
    }
}

/// Extract a session ID from a view context string like "viewing a session (ID: 123)"
fn extract_session_id_from_context(view_context: &str) -> Option<String> {
    // Match pattern: "session (ID: <id>)"
    let marker = "session (ID: ";
    if let Some(start) = view_context.find(marker) {
        let after = &view_context[start + marker.len()..];
        if let Some(end) = after.find(')') {
            let id = after[..end].trim();
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

const MAIN_WINDOW_BACKGROUND: tauri::window::Color = tauri::window::Color(10, 12, 16, 255);

#[tauri::command]
async fn set_window_glass(window: tauri::WebviewWindow, enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    if window.label() == "main" || window.label().starts_with("main-") {
        return window_glass::set_enabled(window, enabled).await;
    }

    let _ = (window, enabled);
    Ok(false)
}

#[tauri::command]
fn set_window_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    if !(0.5..=3.0).contains(&factor) {
        return Err("Window zoom must be between 50% and 300%".into());
    }
    window.set_zoom(factor).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    if window.label() == "main" || window.label().starts_with("main-") {
        title_bar::publish_window_controls(&window);
    }
    Ok(())
}

fn build_main_window(app: &AppHandle, label: &str) -> Result<(), String> {
    let opener_app = app.clone();
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Ida")
        .inner_size(1240.0, 940.0)
        // The webview's native link menu bypasses the frontend click handler.
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
                if let Err(error) = opener_app.opener().open_url(url.as_str(), None::<&str>) {
                    warn!(%error, "Failed to open external link");
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        // Ensure native first-paint isn't white before web content renders.
        .background_color(MAIN_WINDOW_BACKGROUND)
        // Defer first show until web content has finished loading.
        .visible(false)
        .on_page_load(|window, payload| {
            let is_finished = matches!(payload.event(), tauri::webview::PageLoadEvent::Finished);
            let is_intermediate_blank = payload.url().as_str().starts_with("about:blank");

            if is_finished && !is_intermediate_blank {
                #[cfg(target_os = "macos")]
                title_bar::publish_window_controls(&window);
                let _ = window.show();
            }
        })
        .zoom_hotkeys_enabled(false);

    #[cfg(target_os = "macos")]
    let builder = builder
        // Allow the native backdrop to show through clear areas of the webview.
        .transparent(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    let window = builder
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    title_bar::observe_window_controls(&window);
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    Ok(())
}

fn build_about_specs(app: &AppHandle) -> String {
    let pkg = app.package_info();
    let version = pkg.version.to_string();

    let commit = option_env!("IDA_GIT_COMMIT").unwrap_or("unknown");
    let build_date = option_env!("IDA_BUILD_DATE").unwrap_or("unknown");
    let rustc = option_env!("IDA_RUSTC_VERSION").unwrap_or("unknown");

    let os = std::process::Command::new("uname")
        .args(["-smr"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{} {}", std::env::consts::OS, std::env::consts::ARCH));

    let relative = chrono::DateTime::parse_from_rfc3339(build_date)
        .ok()
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .and_then(|dt| {
            let delta = chrono::Utc::now().signed_duration_since(dt);
            let days = delta.num_days();
            if days < 0 {
                return None;
            }
            Some(match days {
                0 => "(today)".to_string(),
                1 => "(1 day ago)".to_string(),
                n => format!("({} days ago)", n),
            })
        })
        .unwrap_or_default();

    let date_line = if relative.is_empty() {
        format!("Date: {build_date}")
    } else {
        format!("Date: {build_date} {relative}")
    };

    format!(
        "Version: {version}\nCommit: {commit}\n{date_line}\nRuntime: Tauri 2\nWebView: WKWebView (WebKit)\nJavaScript Engine: JavaScriptCore\nRust: {rustc}\nOS: {os}"
    )
}

fn build_app_menu(app: &AppHandle) -> Result<Menu<Wry>, String> {
    let new_window = MenuItem::with_id(
        app,
        "new-window",
        "New Window",
        true,
        Some("CmdOrCtrl+Shift+N"),
    )
    .map_err(|e| e.to_string())?;
    let new_session =
        MenuItem::with_id(app, "new-session", "New Session", true, Some("CmdOrCtrl+N"))
            .map_err(|e| e.to_string())?;
    let new_account = MenuItem::with_id(
        app,
        "new-account",
        "New Account",
        true,
        Some("CmdOrCtrl+Shift+A"),
    )
    .map_err(|e| e.to_string())?;
    let open_settings = MenuItem::with_id(
        app,
        "menu-open-settings",
        "Settings...",
        true,
        Some("CmdOrCtrl+,"),
    )
    .map_err(|e| e.to_string())?;

    let open_settings_profile = MenuItem::with_id(
        app,
        "menu-open-settings-profile",
        "Profile",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_storage = MenuItem::with_id(
        app,
        "menu-open-settings-storage",
        "Storage",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_workspace = MenuItem::with_id(
        app,
        "menu-open-settings-workspace",
        "Workspace",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_workflow = MenuItem::with_id(
        app,
        "menu-open-settings-workflow",
        "Workflow",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_cloud_sync = MenuItem::with_id(
        app,
        "menu-open-settings-cloud-sync",
        "Cloud Sync",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_documentation = MenuItem::with_id(
        app,
        "menu-open-settings-documentation",
        "Documentation",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_integrations = MenuItem::with_id(
        app,
        "menu-open-settings-integrations",
        "Integrations",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_system_prompt = MenuItem::with_id(
        app,
        "menu-open-settings-system-prompt",
        "Custom Instructions",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_vocabulary = MenuItem::with_id(
        app,
        "menu-open-settings-vocabulary",
        "Custom Vocabulary",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_acronyms = MenuItem::with_id(
        app,
        "menu-open-settings-acronyms",
        "Company Acronyms",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_shortcuts = MenuItem::with_id(
        app,
        "menu-open-settings-shortcuts",
        "Keyboard Shortcuts",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_permissions = MenuItem::with_id(
        app,
        "menu-open-settings-permissions",
        "Permissions",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_appearance = MenuItem::with_id(
        app,
        "menu-open-settings-appearance",
        "Appearance",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let open_settings_developer = MenuItem::with_id(
        app,
        "menu-open-settings-developer",
        "Developer",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let close_window = MenuItem::with_id(
        app,
        "close-window",
        "Close Window",
        true,
        Some("CmdOrCtrl+W"),
    )
    .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", "Quit Ida", true, Some("CmdOrCtrl+Q"))
        .map_err(|e| e.to_string())?;
    let about = MenuItem::with_id(app, "menu-about", "About Ida", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let check_for_updates = MenuItem::with_id(
        app,
        "menu-check-for-updates",
        "Check for Updates...",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let separator_app = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let separator_about = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let separator_settings = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let separator_file = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let separator_edit = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let separator_window = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;

    let settings_menu = SubmenuBuilder::new(app, "Settings")
        .items(&[
            &open_settings,
            &separator_settings,
            &open_settings_profile,
            &open_settings_storage,
            &open_settings_workspace,
            &open_settings_workflow,
            &open_settings_cloud_sync,
            &open_settings_documentation,
            &open_settings_integrations,
            &open_settings_system_prompt,
            &open_settings_vocabulary,
            &open_settings_acronyms,
            &open_settings_shortcuts,
            &open_settings_permissions,
            &open_settings_appearance,
            &open_settings_developer,
        ])
        .build()
        .map_err(|e| e.to_string())?;

    let app_menu = SubmenuBuilder::new(app, "Ida")
        .items(&[
            &about,
            &check_for_updates,
            &separator_about,
            &settings_menu,
            &separator_app,
            &quit,
        ])
        .build()
        .map_err(|e| e.to_string())?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .items(&[
            &new_window,
            &new_session,
            &new_account,
            &separator_file,
            &close_window,
        ])
        .build()
        .map_err(|e| e.to_string())?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .items(&[
            &PredefinedMenuItem::undo(app, None).map_err(|e| e.to_string())?,
            &PredefinedMenuItem::redo(app, None).map_err(|e| e.to_string())?,
            &separator_edit,
            &PredefinedMenuItem::cut(app, None).map_err(|e| e.to_string())?,
            &PredefinedMenuItem::copy(app, None).map_err(|e| e.to_string())?,
            &PredefinedMenuItem::paste(app, None).map_err(|e| e.to_string())?,
            &PredefinedMenuItem::select_all(app, None).map_err(|e| e.to_string())?,
        ])
        .build()
        .map_err(|e| e.to_string())?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .items(&[&PredefinedMenuItem::fullscreen(app, None).map_err(|e| e.to_string())?])
        .build()
        .map_err(|e| e.to_string())?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .items(&[
            &PredefinedMenuItem::minimize(app, None).map_err(|e| e.to_string())?,
            &separator_window,
            &PredefinedMenuItem::show_all(app, None).map_err(|e| e.to_string())?,
        ])
        .build()
        .map_err(|e| e.to_string())?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()
        .map_err(|e| e.to_string())
}

fn open_new_window(app: &AppHandle) -> Result<(), String> {
    let label = format!("main-{}", WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed));
    build_main_window(app, &label)?;
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

fn show_and_focus_main_window(app: &AppHandle) {
    if let Some(window) = app
        .webview_windows()
        .values()
        .find(|window| window.is_focused().unwrap_or(false))
    {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    if let Some(window) = app.webview_windows().values().next() {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn should_monitor_main_window_label(label: &str) -> bool {
    label == "main" || label.starts_with("main-")
}

fn clear_window_health_failures(label: &str) {
    if let Ok(mut guard) = webview_health_failures().lock() {
        guard.remove(label);
    }
}

fn recreate_main_window(app: &AppHandle, label: &str, reason: &str) {
    warn!(window_label = %label, %reason, "Recreating window after repeated webview failures");

    if let Some(window) = app.get_webview_window(label) {
        let _ = window.close();
    }

    if let Err(err) = build_main_window(app, label) {
        error!(window_label = %label, %reason, error = %err, "Failed to recreate window");
        return;
    }

    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.set_focus();
    }

    clear_window_health_failures(label);
}

pub(crate) fn note_webview_failure_and_maybe_recover(
    app: &AppHandle,
    label: &str,
    reason: &str,
    error: &str,
) {
    if QUIT_REQUESTED.load(Ordering::SeqCst) || !should_monitor_main_window_label(label) {
        return;
    }

    let mut failure_count = 1u8;
    if let Ok(mut guard) = webview_health_failures().lock() {
        let count = guard.entry(label.to_string()).or_insert(0);
        *count = count.saturating_add(1);
        failure_count = *count;
    }

    warn!(
        window_label = %label,
        failures = failure_count,
        %reason,
        error = %error,
        "Webview health failure observed"
    );

    if failure_count >= 3 {
        recreate_main_window(app, label, reason);
    }
}

fn start_webview_health_monitor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if QUIT_REQUESTED.load(Ordering::SeqCst) {
                break;
            }

            tokio::time::sleep(std::time::Duration::from_secs(20)).await;

            if QUIT_REQUESTED.load(Ordering::SeqCst) {
                break;
            }

            let labels: Vec<String> = app
                .webview_windows()
                .keys()
                .filter(|label| should_monitor_main_window_label(label.as_str()))
                .cloned()
                .collect();

            for label in labels {
                let Some(window) = app.get_webview_window(&label) else {
                    clear_window_health_failures(&label);
                    continue;
                };

                match window.eval("window.__idaHealthProbe = Date.now();") {
                    Ok(_) => clear_window_health_failures(&label),
                    Err(err) => {
                        note_webview_failure_and_maybe_recover(
                            &app,
                            &label,
                            "periodic eval probe failed",
                            &err.to_string(),
                        );
                    }
                }
            }
        }
    });
}

fn initialize_profile_data(
    app: &AppHandle,
    state: &AppState,
    workspace_data_dir: &Path,
    profile_data_dir: &Path,
) -> Result<(), String> {
    let workspace_db_path = workspace_data_dir.to_path_buf();
    let profile_db_path = profile_data_dir.to_path_buf();

    // Initialize vault manager and load existing data
    tracing::info!(path = %workspace_db_path.display(), "Initializing vault manager");
    match vaults::VaultManager::new(&workspace_db_path) {
        Ok(vault_manager) => {
            // The workspace registry is shared on this machine, but the last active
            // workspace is profile-scoped. Restore it before the renderer starts
            // issuing local queries so a warm launch never has to wait for the cloud
            // merely to discover which already-local workspace to display.
            if let Some(profile_vault_id) = profiles::load_last_active_vault(profile_data_dir) {
                if vault_manager.get_vault(&profile_vault_id).is_ok() {
                    let active_vaults = vault_manager
                        .get_workspace_config()
                        .map(|config| config.active_vaults)
                        .unwrap_or_default();
                    let already_active = active_vaults.first().map(|vault| vault.vault_id.as_str())
                        == Some(profile_vault_id.as_str());

                    if !already_active {
                        if let Err(error) =
                            vault_manager.set_active_vaults(vec![vaults::ActiveVault {
                                vault_id: profile_vault_id.clone(),
                                enabled_for_chat: true,
                                enabled_for_recommendations: true,
                                priority: 1,
                            }])
                        {
                            tracing::warn!(
                                vault_id = %profile_vault_id,
                                error = %error,
                                "Failed to restore profile workspace during startup"
                            );
                        } else {
                            tracing::info!(
                                vault_id = %profile_vault_id,
                                "Restored profile workspace from local startup state"
                            );
                        }
                    }
                }
            }

            // Get the first vault's database for backward compatibility
            if let Ok(first_vault) = vault_manager.get_first_vault() {
                if vault_manager.get_vault_db(&first_vault.id).is_ok() {
                    if let Ok(mut db_guard) = state.vector_db.lock() {
                        let db_path = PathBuf::from(&first_vault.path).join("vault.db");
                        if let Ok(db) = vectordb::VectorDB::new(&db_path) {
                            *db_guard = Some(db);
                            tracing::info!(
                                "Loaded first vault database for backward compatibility"
                            );
                        }
                    }
                }
            }

            if let Ok(mut manager_guard) = state.vault_manager.lock() {
                // Load persisted sync settings before storing the manager
                if let Ok(mut sync_settings) = vault_manager.get_sync_settings() {
                    if apply_calendar_sync_build_default(&mut sync_settings) {
                        let _ = vault_manager.update_sync_settings(sync_settings.clone());
                    }

                    if let Some(sync_state) = app.try_state::<sync::SyncManagerState>() {
                        sync_state.last_synced_at.store(
                            sync_settings.last_synced_at,
                            std::sync::atomic::Ordering::Relaxed,
                        );
                        sync_state.background_sync_enabled.store(
                            sync_settings.background_sync_enabled,
                            std::sync::atomic::Ordering::Relaxed,
                        );
                        sync_state.calendar_sync_enabled.store(
                            sync_settings.calendar_sync_enabled,
                            std::sync::atomic::Ordering::Relaxed,
                        );
                        sync_state.vault_content_sync_enabled.store(
                            sync_settings.vault_content_sync_enabled,
                            std::sync::atomic::Ordering::Relaxed,
                        );
                        tracing::info!(
                            last_synced_at = sync_settings.last_synced_at,
                            background_sync_enabled = sync_settings.background_sync_enabled,
                            calendar_sync_enabled = sync_settings.calendar_sync_enabled,
                            vault_content_sync_enabled = sync_settings.vault_content_sync_enabled,
                            "Loaded persisted sync settings"
                        );
                    }
                }

                *manager_guard = Some(vault_manager);
                tracing::info!("Successfully initialized vault manager");
            }
        }
        Err(e) => {
            tracing::error!(error = %e, "Failed to initialize vault manager");
        }
    }

    if let Err(error) = db_config::migrate_legacy_session_db_filename(&workspace_db_path) {
        tracing::warn!(
            error = %error,
            workspace_path = %workspace_db_path.display(),
            "Failed migrating legacy session DB filename"
        );
    }

    let session_db_file = db_config::get_session_db_path(&workspace_db_path);
    eprintln!(
        "[sync-debug] startup workspace_data_dir={} profile_data_dir={} session_db_file={} env={}",
        workspace_db_path.display(),
        profile_db_path.display(),
        session_db_file.display(),
        db_config::get_env_label()
    );

    // Initialize session DB (creates if doesn't exist)
    tracing::debug!(path = %session_db_file.display(), "Initializing session DB");
    match sessions::SessionDB::new(&session_db_file) {
        Ok(session_db) => {
            match session_db.get_all_accounts() {
                Ok(accounts) => {
                    let sample: Vec<String> = accounts
                        .iter()
                        .take(5)
                        .map(|account| {
                            format!("{}:{}:{:?}", account.id, account.name, account.assignees)
                        })
                        .collect();
                    eprintln!(
                        "[sync-debug] startup session_db_loaded path={} account_count={} sample_accounts={:?}",
                        session_db_file.display(),
                        accounts.len(),
                        sample
                    );
                }
                Err(err) => {
                    eprintln!(
                        "[sync-debug] startup session_db_loaded path={} account_count_error={}",
                        session_db_file.display(),
                        err
                    );
                }
            }

            // Backfill legacy sessions that predate vault scoping so they remain visible.
            // Prefer account-linked vaults first, then assign any remaining sessions to
            // the default vault.
            let default_vault_id = state.vault_manager.lock().ok().and_then(|manager_guard| {
                manager_guard.as_ref().and_then(|manager| {
                    manager.get_default_indexing_vault_id().ok().or_else(|| {
                        manager.get_workspace_config().ok().and_then(|config| {
                            config.active_vaults.first().map(|v| v.vault_id.clone())
                        })
                    })
                })
            });

            if let Some(default_vault_id) = default_vault_id {
                match session_db.backfill_legacy_vault_ids(&default_vault_id) {
                    Ok(report) => {
                        if report.sessions_from_account_vault > 0
                            || report.sessions_to_default_vault > 0
                            || report.accounts_to_default_vault > 0
                            || report.accounts_aligned_to_linked_sessions_vault > 0
                            || report.talk_tracks_to_default_vault > 0
                        {
                            tracing::info!(
                                sessions_from_account_vault = report.sessions_from_account_vault,
                                sessions_to_default_vault = report.sessions_to_default_vault,
                                accounts_to_default_vault = report.accounts_to_default_vault,
                                accounts_aligned_to_linked_sessions_vault = report.accounts_aligned_to_linked_sessions_vault,
                                talk_tracks_to_default_vault = report.talk_tracks_to_default_vault,
                                default_vault_id = %default_vault_id,
                                "Backfilled legacy vault assignments"
                            );
                        }
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "Failed to backfill legacy vault assignments");
                    }
                }
            } else {
                tracing::warn!("No default or active workspace vault available; skipping legacy vault backfill");
            }

            // Clean up any duplicate notes from previous versions
            match session_db.cleanup_duplicate_notes() {
                Ok(deleted) if deleted > 0 => {
                    tracing::info!(deleted, "Cleaned up duplicate session notes");
                }
                Err(e) => {
                    tracing::warn!(error = %e, "Failed to cleanup duplicate notes");
                }
                _ => {}
            }

            if let Ok(mut db_guard) = state.session_db.lock() {
                *db_guard = Some(session_db);
                tracing::info!("Successfully initialized session DB");
            }
        }
        Err(e) => {
            tracing::error!(error = %e, "Failed to initialize session DB");
        }
    }

    // Phase 1 of local DB consolidation: store learning tables in the main
    // sessions DB file and import legacy standalone learning rows once.
    let learning_db_file = session_db_file.clone();
    let legacy_learning_db_file = db_config::get_learning_db_path(&workspace_db_path);
    tracing::debug!(path = %learning_db_file.display(), "Initializing learning DB");
    match learning::LearningDB::new(&learning_db_file) {
        Ok(learning_db) => {
            if legacy_learning_db_file != learning_db_file {
                match learning_db.import_legacy_corrections_from(&legacy_learning_db_file) {
                    Ok(imported) if imported > 0 => {
                        tracing::info!(
                            imported,
                            source = %legacy_learning_db_file.display(),
                            destination = %learning_db_file.display(),
                            "Imported legacy learning corrections into consolidated workspace DB"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            source = %legacy_learning_db_file.display(),
                            destination = %learning_db_file.display(),
                            "Failed importing legacy learning corrections"
                        );
                    }
                }
            }

            if let Ok(mut db_guard) = state.learning_db.lock() {
                *db_guard = Some(learning_db);
                tracing::info!("Successfully initialized learning DB");
            }
        }
        Err(e) => {
            tracing::error!(error = %e, "Failed to initialize learning DB");
        }
    }

    // Initialize vault-scoped acronyms and vocabulary from shared workspace storage
    let active_vault_id = get_primary_active_workspace_vault_id(state);
    acronyms::set_active_vault(active_vault_id.clone());
    vocabulary::set_active_vault(active_vault_id.clone());

    tracing::debug!(
        path = %workspace_db_path.display(),
        vault_id = ?active_vault_id,
        "Initializing vault-scoped acronyms and vocabulary"
    );
    let workspace_path_clone = workspace_db_path.clone();
    let profile_path_clone = profile_db_path.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let vault_id = active_vault_id.as_deref();

            if let Err(e) = acronyms::init_acronyms_for_vault(
                &workspace_path_clone,
                vault_id,
            )
            .await
            {
                tracing::warn!(error = %e, "Failed to initialize vault-scoped acronyms, starting with empty set");
            }

            let legacy_acronyms_path = profile_path_clone.join("acronyms.json");
            if legacy_acronyms_path.exists()
                && acronyms::get_acronyms_for_vault(vault_id).mappings.is_empty()
            {
                if let Ok(legacy) = acronyms::load_acronyms_from_file(&legacy_acronyms_path).await {
                    if !legacy.mappings.is_empty() {
                        acronyms::set_acronyms_for_vault(vault_id, legacy);
                        let _ = acronyms::persist_acronyms_for_vault(&workspace_path_clone, vault_id).await;
                    }
                }
            }

            if let Err(e) = vocabulary::init_vocabulary_for_vault(
                &workspace_path_clone,
                vault_id,
            )
            .await
            {
                tracing::warn!(error = %e, "Failed to initialize vault-scoped vocabulary, starting with empty set");
            }

            let legacy_vocab_path = profile_path_clone.join("vocabulary.json");
            if legacy_vocab_path.exists()
                && vocabulary::get_vocabulary_for_vault(vault_id).terms.is_empty()
            {
                if let Ok(legacy) = vocabulary::load_vocabulary_from_file(&legacy_vocab_path).await {
                    if !legacy.terms.is_empty() {
                        vocabulary::set_vocabulary_for_vault(vault_id, legacy);
                        let _ = vocabulary::persist_vocabulary_for_vault(&workspace_path_clone, vault_id).await;
                    }
                }
            }
        });
    });

    // Restore persisted OAuth session if available
    if let Some(auth_state) = app.try_state::<oauth::AuthState>() {
        if let Some(session) = oauth::load_persisted_session(&profile_db_path) {
            oauth::restore_session_to_state(&auth_state, &session);
            tracing::info!("Restored OAuth session for {}", session.user_info.email);

            // Refresh now that calendar auth is available.
            refresh_tray_menu(app.clone());
        }
    }

    Ok(())
}

#[tauri::command]
fn show_notification_window(app: AppHandle, label: String) -> Result<(), String> {
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("Notification window not found: {label}"))?;

    #[cfg(target_os = "macos")]
    {
        // A regular NSWindow activates Ida when clicked even when Tauri marks it
        // non-focusable. A non-activating NSPanel accepts the notification action
        // click without bringing the rest of Ida to the foreground.
        let panel = window
            .to_panel::<MeetingNotificationPanel>()
            .map_err(|error| format!("Failed to prepare notification panel: {error}"))?;
        panel.set_style_mask(StyleMask::empty().borderless().nonactivating_panel().into());
        panel.set_floating_panel(true);
        panel.set_hides_on_deactivate(false);
        panel.show();
    }

    #[cfg(not(target_os = "macos"))]
    window.show().map_err(|error| error.to_string())?;

    Ok(())
}

#[tauri::command]
fn close_notification_window(app: AppHandle, label: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Ok(panel) = app.get_webview_panel(&label) {
        let window = panel
            .to_window()
            .ok_or_else(|| format!("Failed to restore notification window: {label}"))?;
        window.close().map_err(|error| error.to_string())?;
        return Ok(());
    }

    if let Some(window) = app.get_webview_window(&label) {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FrontmostWindowBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FrontmostWindowContext {
    app_name: String,
    window_title: Option<String>,
    bounds: Option<FrontmostWindowBounds>,
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn get_frontmost_window_context() -> Result<Option<FrontmostWindowContext>, String> {
    let script = r#"
(() => {
    try {
        const se = Application('System Events');
        const frontProc = se.applicationProcesses.whose({ frontmost: true })[0];
        if (!frontProc) {
            return '';
        }

        let appName = '';
        let title = null;
        let bounds = null;

        try {
            appName = frontProc.name() || '';
        } catch (_) {}

        try {
            const frontWindow = frontProc.windows[0];
            if (frontWindow) {
                try {
                    const windowName = frontWindow.name();
                    title = windowName ? String(windowName) : null;
                } catch (_) {}

                try {
                    const b = frontWindow.bounds();
                    if (b && b.length === 4) {
                        const left = Number(b[0]);
                        const top = Number(b[1]);
                        const right = Number(b[2]);
                        const bottom = Number(b[3]);
                        if (Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(right) && Number.isFinite(bottom)) {
                            bounds = {
                                x: left,
                                y: top,
                                width: Math.max(0, right - left),
                                height: Math.max(0, bottom - top),
                            };
                        }
                    }
                } catch (_) {}
            }
        } catch (_) {}

        return JSON.stringify({
            app_name: String(appName || ''),
            window_title: title,
            bounds,
        });
    } catch (_) {
        return '';
    }
})();
"#;

    let output = std::process::Command::new("osascript")
        .args(["-l", "JavaScript", "-e", script])
        .output()
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        return Ok(None);
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stdout.is_empty() {
        return Ok(None);
    }

    let parsed = serde_json::from_str::<FrontmostWindowContext>(&stdout)
        .map_err(|e| format!("Failed to parse frontmost window context: {e}"))?;

    Ok(Some(parsed))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn get_frontmost_window_context() -> Result<Option<FrontmostWindowContext>, String> {
    Ok(None)
}

#[tauri::command]
async fn track_telemetry_event(
    app: AppHandle,
    event_type: String,
    event_data: Option<serde_json::Value>,
) -> Result<(), String> {
    telemetry::TelemetryTracker::track_event(&app, &event_type, event_data)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn track_telemetry_feature(app: AppHandle, feature: String) -> Result<(), String> {
    telemetry::TelemetryTracker::track_feature_use(&app, &feature)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn track_telemetry_error(
    app: AppHandle,
    error_type: String,
    error_message: String,
    context: Option<serde_json::Value>,
) -> Result<(), String> {
    telemetry::TelemetryTracker::track_error(&app, &error_type, &error_message, context)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn track_telemetry_performance(
    app: AppHandle,
    operation: String,
    duration_ms: u64,
    metadata: Option<serde_json::Value>,
) -> Result<(), String> {
    telemetry::TelemetryTracker::track_performance(&app, &operation, duration_ms, metadata)
        .await
        .map_err(|e| e.to_string())
}

async fn admin_metrics_get(
    app_handle: &tauri::AppHandle,
    url: String,
) -> Result<reqwest::Response, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Admin metrics unavailable ({})", response.status()));
    }
    Ok(response)
}

#[tauri::command]
async fn get_admin_analytics_stats(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/stats", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_analytics_daily_stats(
    app_handle: tauri::AppHandle,
    days: i32,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/stats/last-days/{}", server_url, days);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

fn admin_event_string(value: Option<&serde_json::Value>) -> Option<String> {
    match value {
        Some(serde_json::Value::String(text)) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        _ => None,
    }
}

fn admin_event_email_from_object(
    object: &serde_json::Map<String, serde_json::Value>,
) -> Option<String> {
    for key in ["user_email", "email", "userEmail", "created_by"] {
        if let Some(email) = admin_event_string(object.get(key)) {
            if email.contains('@') {
                return Some(email);
            }
        }
    }

    if let Some(user) = object.get("user").and_then(|value| value.as_object()) {
        if let Some(email) = admin_event_string(user.get("email")) {
            if email.contains('@') {
                return Some(email);
            }
        }
    }

    if let Some(context) = object.get("context").and_then(|value| value.as_object()) {
        for key in ["user_email", "email", "userEmail"] {
            if let Some(email) = admin_event_string(context.get(key)) {
                if email.contains('@') {
                    return Some(email);
                }
            }
        }
    }

    if let Some(metadata) = object.get("metadata").and_then(|value| value.as_object()) {
        for key in ["user_email", "email", "userEmail"] {
            if let Some(email) = admin_event_string(metadata.get(key)) {
                if email.contains('@') {
                    return Some(email);
                }
            }
        }
    }

    None
}

fn admin_event_email_from_value(value: &serde_json::Value) -> Option<String> {
    value.as_object().and_then(admin_event_email_from_object)
}

fn parse_admin_event_data(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                serde_json::from_str::<serde_json::Value>(trimmed)
                    .unwrap_or(serde_json::Value::String(text))
            } else {
                serde_json::Value::String(text)
            }
        }
        other => other,
    }
}

fn is_admin_event_base_key(key: &str) -> bool {
    matches!(
        key,
        "id" | "event_type"
            | "eventType"
            | "type"
            | "event_data"
            | "eventData"
            | "payload"
            | "data"
            | "timestamp"
            | "created_at"
            | "createdAt"
            | "version"
            | "user_email"
            | "email"
            | "userEmail"
            | "created_by"
    )
}

fn is_missing_admin_event_data(value: Option<&serde_json::Value>) -> bool {
    match value {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::Object(object)) => object.is_empty(),
        _ => false,
    }
}

fn normalize_admin_analytics_event(mut event: serde_json::Value) -> serde_json::Value {
    let Some(object) = event.as_object_mut() else {
        return event;
    };

    if !object.contains_key("event_type") {
        if let Some(event_type) = admin_event_string(object.get("eventType"))
            .or_else(|| admin_event_string(object.get("type")))
        {
            object.insert(
                "event_type".to_string(),
                serde_json::Value::String(event_type),
            );
        }
    }

    if !object.contains_key("timestamp") {
        if let Some(timestamp) = object
            .get("created_at")
            .cloned()
            .or_else(|| object.get("createdAt").cloned())
        {
            object.insert("timestamp".to_string(), timestamp);
        }
    }

    let top_level_email = admin_event_email_from_object(object);
    let mut event_data = object
        .remove("event_data")
        .or_else(|| object.remove("eventData"))
        .or_else(|| object.remove("payload"))
        .or_else(|| object.remove("data"))
        .map(parse_admin_event_data);

    if is_missing_admin_event_data(event_data.as_ref()) {
        let mut flattened_payload = serde_json::Map::new();
        for (key, value) in object.iter() {
            if !is_admin_event_base_key(key) && !value.is_null() {
                flattened_payload.insert(key.clone(), value.clone());
            }
        }

        if !flattened_payload.is_empty() {
            event_data = Some(serde_json::Value::Object(flattened_payload));
        }
    }

    let user_email = event_data
        .as_ref()
        .and_then(admin_event_email_from_value)
        .or(top_level_email);

    if let Some(email) = user_email.as_ref() {
        object.insert(
            "user_email".to_string(),
            serde_json::Value::String(email.clone()),
        );
    }

    match (event_data, user_email) {
        (Some(serde_json::Value::Object(mut payload)), Some(email)) => {
            payload
                .entry("user_email".to_string())
                .or_insert(serde_json::Value::String(email));
            object.insert("event_data".to_string(), serde_json::Value::Object(payload));
        }
        (Some(payload), Some(email)) => {
            object.insert(
                "event_data".to_string(),
                serde_json::json!({
                    "value": payload,
                    "user_email": email,
                }),
            );
        }
        (Some(payload), None) => {
            object.insert("event_data".to_string(), payload);
        }
        (None, Some(email)) => {
            object.insert(
                "event_data".to_string(),
                serde_json::json!({ "user_email": email }),
            );
        }
        (None, None) => {}
    }

    event
}

fn truncate_admin_analytics_events(events: &mut Vec<serde_json::Value>, limit: Option<i32>) {
    let Some(limit) = limit else {
        return;
    };
    if limit <= 0 {
        events.clear();
        return;
    }
    let limit = limit as usize;
    if limit < events.len() {
        events.truncate(limit);
    }
}

fn normalize_admin_analytics_events_response(
    mut data: serde_json::Value,
    limit: Option<i32>,
) -> serde_json::Value {
    if let Some(events) = data.as_array_mut() {
        for event in events.iter_mut() {
            *event = normalize_admin_analytics_event(std::mem::take(event));
        }
        truncate_admin_analytics_events(events, limit);
        return data;
    }

    if let Some(object) = data.as_object_mut() {
        for key in ["events", "data", "recent_events", "recentEvents"] {
            if let Some(value) = object.remove(key) {
                match value {
                    serde_json::Value::Array(mut events) => {
                        for event in events.iter_mut() {
                            *event = normalize_admin_analytics_event(std::mem::take(event));
                        }
                        truncate_admin_analytics_events(&mut events, limit);
                        return serde_json::Value::Array(events);
                    }
                    other => {
                        object.insert(key.to_string(), other);
                    }
                }
            }
        }
    }

    data
}

#[tauri::command]
async fn get_admin_analytics_recent_events(
    app_handle: tauri::AppHandle,
    limit: Option<i32>,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/events/recent", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    let data = resp
        .json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())?;
    Ok(normalize_admin_analytics_events_response(data, limit))
}

#[tauri::command]
async fn get_admin_analytics_users(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/users", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_website_analytics(
    app_handle: tauri::AppHandle,
    days: Option<i32>,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let days = days.unwrap_or(30).clamp(1, 365);
    let server_url = crate::sync::SyncConfig::default().server_url;
    let response = reqwest::Client::new()
        .get(format!(
            "{server_url}/api/admin/website-analytics?days={days}"
        ))
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Website analytics request failed ({status}): {body}"
        ));
    }
    response
        .json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

async fn admin_payment_campaign_request(
    app_handle: &tauri::AppHandle,
    method: reqwest::Method,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let client = reqwest::Client::new();
    let mut request = client
        .request(method, format!("{server_url}{path}"))
        .bearer_auth(access_token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(if body.trim().is_empty() {
            format!("Campaign request failed ({status})")
        } else {
            body
        });
    }
    response
        .json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_payment_email_campaign(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    admin_payment_campaign_request(
        &app_handle,
        reqwest::Method::GET,
        "/api/email/admin/payment-campaign",
        None,
    )
    .await
}

#[tauri::command]
async fn save_payment_email_campaign(
    app_handle: tauri::AppHandle,
    campaign: serde_json::Value,
) -> Result<serde_json::Value, String> {
    admin_payment_campaign_request(
        &app_handle,
        reqwest::Method::PUT,
        "/api/email/admin/payment-campaign",
        Some(campaign),
    )
    .await
}

#[tauri::command]
async fn send_payment_email_campaign_test(
    app_handle: tauri::AppHandle,
    email: String,
    campaign: serde_json::Value,
) -> Result<serde_json::Value, String> {
    admin_payment_campaign_request(
        &app_handle,
        reqwest::Method::POST,
        "/api/email/admin/payment-campaign/test",
        Some(serde_json::json!({ "email": email, "campaign": campaign })),
    )
    .await
}

#[tauri::command]
async fn launch_payment_email_campaign(
    app_handle: tauri::AppHandle,
    campaign: serde_json::Value,
    selected_recipient_emails: Vec<String>,
) -> Result<serde_json::Value, String> {
    admin_payment_campaign_request(
        &app_handle,
        reqwest::Method::POST,
        "/api/email/admin/payment-campaign/launch",
        Some(serde_json::json!({
            "campaign": campaign,
            "selected_recipient_emails": selected_recipient_emails,
        })),
    )
    .await
}

#[tauri::command]
async fn get_admin_workspace_metrics(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/admin/workspaces", server_url);
    let resp = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace metrics request failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_workspace_users(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/admin/workspaces/{}/users", server_url, workspace_id);
    let resp = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Workspace users request failed ({status}): {body}"));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

async fn workspace_settings_request(
    handle: &tauri::AppHandle,
    workspace_id: &str,
    admin: bool,
    setting: &str,
    config: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if workspace_id.trim().is_empty() {
        return Err("Workspace ID is required".into());
    }
    let token = sync::CloudSyncClient::get_valid_access_token(handle)
        .await
        .map_err(|e| e.to_string())?;
    let mut url = reqwest::Url::parse(&crate::sync::SyncConfig::default().server_url)
        .map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "Invalid server URL")?
        .extend(if admin {
            ["api", "admin", "workspaces", workspace_id, setting]
        } else {
            ["api", "sync", "vault", workspace_id, setting]
        });
    let client = reqwest::Client::new();
    let request = match config {
        Some(config) => client.put(url).json(&config),
        None => client.get(url),
    };
    let response = request
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Workspace {setting} request failed ({}): {}",
            response.status(),
            response.text().await.unwrap_or_default()
        ));
    }
    response.json().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_workspace_features(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    workspace_settings_request(&app_handle, &workspace_id, false, "features", None).await
}

#[tauri::command]
async fn get_admin_workspace_features(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    workspace_settings_request(&app_handle, &workspace_id, true, "features", None).await
}

#[tauri::command]
async fn update_admin_workspace_features(
    app_handle: tauri::AppHandle,
    workspace_id: String,
    config: serde_json::Value,
) -> Result<serde_json::Value, String> {
    workspace_settings_request(&app_handle, &workspace_id, true, "features", Some(config)).await
}

#[tauri::command]
async fn get_workspace_domain_join(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    workspace_settings_request(&app_handle, &workspace_id, false, "domain-join", None).await
}

#[tauri::command]
async fn update_workspace_domain_join(
    app_handle: tauri::AppHandle,
    workspace_id: String,
    access: String,
) -> Result<serde_json::Value, String> {
    ensure_admin_workspace_writes_disabled(&app_handle, "update workspace domain joining")?;
    workspace_settings_request(
        &app_handle,
        &workspace_id,
        false,
        "domain-join",
        Some(serde_json::json!({ "access": access })),
    )
    .await
}

#[tauri::command]
async fn get_workspace_comment_emails(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    workspace_settings_request(&app_handle, &workspace_id, false, "comment-emails", None).await
}

#[tauri::command]
async fn update_workspace_comment_emails(
    app_handle: tauri::AppHandle,
    workspace_id: String,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    ensure_admin_workspace_writes_disabled(&app_handle, "update workspace comment emails")?;
    workspace_settings_request(
        &app_handle,
        &workspace_id,
        false,
        "comment-emails",
        Some(serde_json::json!({ "enabled": enabled })),
    )
    .await
}

#[tauri::command]
async fn get_admin_workspace_navigation(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/admin/workspaces/{}/navigation",
        server_url, workspace_id
    );
    let resp = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace navigation request failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn update_admin_workspace_navigation(
    app_handle: tauri::AppHandle,
    workspace_id: String,
    config: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/admin/workspaces/{}/navigation",
        server_url, workspace_id
    );
    let resp = reqwest::Client::new()
        .put(url)
        .bearer_auth(access_token)
        .json(&config)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace navigation update failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_workspace_navigation_config(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/sync/vault/{}/navigation", server_url, workspace_id);
    let resp = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace navigation request failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn update_workspace_navigation_config(
    app_handle: tauri::AppHandle,
    workspace_id: String,
    config: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/sync/vault/{}/navigation", server_url, workspace_id);
    let resp = reqwest::Client::new()
        .put(url)
        .bearer_auth(access_token)
        .json(&config)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace navigation update failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn archive_admin_workspace(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/admin/workspaces/{}/archive",
        server_url, workspace_id
    );
    let resp = reqwest::Client::new()
        .post(url)
        .bearer_auth(access_token)
        .json(&serde_json::json!({
            "reason": "Archived from the super-admin workspace panel",
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace archive request failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn restore_admin_workspace(
    app_handle: tauri::AppHandle,
    workspace_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/admin/workspaces/{}/restore",
        server_url, workspace_id
    );
    let resp = reqwest::Client::new()
        .post(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Workspace restore request failed ({status}): {body}"
        ));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_access_requests(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/admin/access-requests", server_url);
    let client = reqwest::Client::new();
    let mut resp = client
        .get(url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    // Compatibility for servers that predate the authenticated admin route.
    // New servers never use this legacy read fallback.
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        let legacy_url = format!("{}/api/analytics/access-requests", server_url);
        resp = client
            .get(legacy_url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Access requests fetch failed ({status}): {body}"));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn dismiss_admin_access_request(
    app_handle: tauri::AppHandle,
    request_id: String,
) -> Result<serde_json::Value, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let request_id = request_id.trim();
    if uuid::Uuid::parse_str(request_id).is_err() {
        return Err("Invalid access request ID".to_string());
    }

    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/admin/access-requests/{}", server_url, request_id);
    let resp = reqwest::Client::new()
        .delete(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Lead dismissal failed ({status}): {body}"));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_error_stats(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/stats/errors", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_performance_stats(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/api/analytics/stats/performance", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_admin_health_detailed(
    app_handle: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let server_url = crate::sync::SyncConfig::default().server_url;
    let url = format!("{}/health/detailed", server_url);
    let resp = admin_metrics_get(&app_handle, url).await?;
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_recommendations_diagnostics(
    state: State<'_, AppState>,
) -> Result<RecommendationDiagnostics, String> {
    let transcript_word_count = state
        .full_transcript
        .lock()
        .map_err(|_| "Failed to lock full_transcript".to_string())?
        .split_whitespace()
        .count();

    let last_recommendation_word_count =
        state.last_recommendation_word_count.load(Ordering::Relaxed) as usize;
    let word_increase_since_last =
        transcript_word_count.saturating_sub(last_recommendation_word_count);

    let seconds_since_last_recommendation = state
        .last_recommendation_time
        .lock()
        .map_err(|_| "Failed to lock last_recommendation_time".to_string())?
        .elapsed()
        .as_secs();

    let last_recommendation_text = state
        .last_recommendation
        .lock()
        .map_err(|_| "Failed to lock last_recommendation".to_string())?
        .clone();
    let last_recommendation_text_len = last_recommendation_text.len();
    let last_recommendation_excerpt = last_recommendation_text
        .chars()
        .take(120)
        .collect::<String>();

    let docs_base_url_set = state
        .docs_base_url
        .lock()
        .map(|v| v.as_ref().is_some_and(|s| !s.trim().is_empty()))
        .unwrap_or(false);

    let mut active_vault_ids_for_recommendations = Vec::new();
    let mut active_vaults = Vec::new();
    let mut total_active_chunks: i64 = 0;

    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(ref vm) = *manager_guard {
            if let Ok(vault_id) = vm.get_active_vault_id_for_recommendations() {
                if let Some(vault_id) = vault_id {
                    active_vault_ids_for_recommendations.push(vault_id.clone());
                    if let Ok(vault) = vm.get_vault(&vault_id) {
                        total_active_chunks += vault.stats.chunk_count;
                        active_vaults.push(RecommendationDiagnosticsVault {
                            id: vault.id,
                            name: vault.name,
                            source_count: vault.stats.source_count,
                            chunk_count: vault.stats.chunk_count,
                        });
                    }
                }
            }
        }
    }

    let should_generate_now = transcript_word_count >= 5
        && word_increase_since_last >= 15
        && seconds_since_last_recommendation >= 3;

    Ok(RecommendationDiagnostics {
        is_capturing: state.is_capturing.load(Ordering::Relaxed),
        transcript_word_count,
        last_recommendation_word_count,
        word_increase_since_last,
        seconds_since_last_recommendation,
        should_generate_now,
        last_recommendation_text_len,
        last_recommendation_excerpt,
        active_vault_ids_for_recommendations,
        active_vaults,
        total_active_chunks,
        docs_base_url_set,
    })
}

// Global application state
struct AppState {
    is_capturing: Arc<AtomicBool>,
    device_name: Arc<Mutex<String>>,
    audio_level: Arc<AtomicU32>,
    input_monitor_level: Arc<AtomicU32>,
    input_monitor_running: Arc<AtomicBool>,
    meeting_indicator_monitor_running: Arc<AtomicBool>,
    full_transcript: Arc<Mutex<String>>,
    last_recommendation_word_count: Arc<AtomicU32>,
    last_recommendation: Arc<Mutex<String>>,
    last_recommendation_time: Arc<Mutex<std::time::Instant>>,
    recommendation_history: Arc<Mutex<Vec<String>>>,
    recommendation_signature_history: Arc<Mutex<Vec<String>>>,
    recommendation_in_flight: Arc<AtomicBool>,
    vector_db: Arc<Mutex<Option<vectordb::VectorDB>>>,
    test_mode: Arc<AtomicBool>,
    instant_recs_enabled: Arc<AtomicBool>,
    user_prompt_addendum: Arc<Mutex<String>>,
    docs_base_url: Arc<Mutex<Option<String>>>,
    session_db: Arc<Mutex<Option<sessions::SessionDB>>>,
    current_session_id: Arc<Mutex<Option<String>>>,
    vault_manager: Arc<Mutex<Option<vaults::VaultManager>>>,
    learning_db: Arc<Mutex<Option<learning::LearningDB>>>,
    /// Serializes bulk background DB writers (calendar sync, background sync) so
    /// they don't compete for WAL locks simultaneously. Realtime sync bypasses
    /// this gate to stay responsive — individual realtime mutations are small
    /// and `busy_timeout` handles brief WAL contention.
    background_write_gate: Arc<AsyncMutex<()>>,
    /// Persistent, process-wide fail-closed barrier while a super admin is
    /// viewing another tenant. This is intentionally independent of webview
    /// localStorage so reloads and background Rust tasks cannot bypass it.
    admin_workspace_guard: Arc<Mutex<Option<AdminWorkspaceGuard>>>,
}

#[derive(Serialize)]
struct RecommendationDiagnosticsVault {
    id: String,
    name: String,
    source_count: i64,
    chunk_count: i64,
}

#[derive(Serialize)]
struct RecommendationDiagnostics {
    is_capturing: bool,
    transcript_word_count: usize,
    last_recommendation_word_count: usize,
    word_increase_since_last: usize,
    seconds_since_last_recommendation: u64,
    should_generate_now: bool,
    last_recommendation_text_len: usize,
    last_recommendation_excerpt: String,
    active_vault_ids_for_recommendations: Vec<String>,
    active_vaults: Vec<RecommendationDiagnosticsVault>,
    total_active_chunks: i64,
    docs_base_url_set: bool,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            is_capturing: Arc::new(AtomicBool::new(false)),
            device_name: Arc::new(Mutex::new(String::from("Not initialized"))),
            audio_level: Arc::new(AtomicU32::new(0)),
            input_monitor_running: Arc::new(AtomicBool::new(false)),
            input_monitor_level: Arc::new(AtomicU32::new(0)),
            meeting_indicator_monitor_running: Arc::new(AtomicBool::new(false)),
            full_transcript: Arc::new(Mutex::new(String::new())),
            last_recommendation_word_count: Arc::new(AtomicU32::new(0)),
            last_recommendation: Arc::new(Mutex::new(String::new())),
            last_recommendation_time: Arc::new(Mutex::new(std::time::Instant::now())),
            recommendation_history: Arc::new(Mutex::new(Vec::new())),
            recommendation_signature_history: Arc::new(Mutex::new(Vec::new())),
            recommendation_in_flight: Arc::new(AtomicBool::new(false)),
            vector_db: Arc::new(Mutex::new(None)),
            test_mode: Arc::new(AtomicBool::new(false)),
            instant_recs_enabled: Arc::new(AtomicBool::new(true)),
            user_prompt_addendum: Arc::new(Mutex::new(
                chat::DEFAULT_USER_PROMPT_ADDENDUM.to_string(),
            )),
            docs_base_url: Arc::new(Mutex::new(None)),
            session_db: Arc::new(Mutex::new(None)),
            current_session_id: Arc::new(Mutex::new(None)),
            vault_manager: Arc::new(Mutex::new(None)),
            learning_db: Arc::new(Mutex::new(None)),
            background_write_gate: Arc::new(AsyncMutex::new(())),
            admin_workspace_guard: Arc::new(Mutex::new(None)),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct MeetingIndicatorMonitorUpdate {
    action: String,
    event_id: Option<String>,
    summary: Option<String>,
    start: Option<String>,
    end: Option<String>,
    platform: Option<String>,
    bounds: Option<FrontmostWindowBounds>,
}

fn detect_call_platform_from_window(ctx: &FrontmostWindowContext) -> Option<&'static str> {
    let app = ctx.app_name.to_lowercase();
    let title = ctx
        .window_title
        .as_ref()
        .map(|value| value.to_lowercase())
        .unwrap_or_default();
    let combined = format!("{} {}", app, title);

    if combined.contains("zoom") || combined.contains("zoom.us") {
        return Some("zoom");
    }
    if combined.contains("microsoft teams") || combined.contains("teams") {
        return Some("teams");
    }

    let is_browser = [
        "chrome", "arc", "safari", "firefox", "brave", "edge", "opera",
    ]
    .iter()
    .any(|browser| app.contains(browser));
    if is_browser {
        if title.contains("google meet")
            || title.contains("meet.google.com")
            || title.contains(" meet")
        {
            return Some("meet");
        }
        if title.contains("zoom") {
            return Some("zoom");
        }
        if title.contains("teams") {
            return Some("teams");
        }
    }

    if combined.contains("google meet") || combined.contains("meet.google.com") {
        return Some("meet");
    }

    None
}

fn start_meeting_indicator_monitor(app: AppHandle) {
    let state = app.state::<AppState>();
    let running_flag = Arc::clone(&state.meeting_indicator_monitor_running);
    if running_flag.swap(true, Ordering::SeqCst) {
        return;
    }

    tauri::async_runtime::spawn(async move {
        let mut last_key: Option<String> = None;

        loop {
            if QUIT_REQUESTED.load(Ordering::SeqCst) {
                break;
            }

            let call_window = match get_frontmost_window_context() {
                Ok(value) => value,
                Err(_) => None,
            };

            let active_platform = call_window
                .as_ref()
                .and_then(detect_call_platform_from_window);

            let update = if let Some(platform) = active_platform {
                let title = call_window
                    .as_ref()
                    .and_then(|ctx| ctx.window_title.clone())
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| {
                        let label = match platform {
                            "meet" => "Google Meet",
                            "zoom" => "Zoom",
                            "teams" => "Microsoft Teams",
                            _ => "Meeting",
                        };
                        format!("{} Meeting", label)
                    });
                let start = chrono::Utc::now().to_rfc3339();
                let end = (chrono::Utc::now() + chrono::Duration::minutes(60)).to_rfc3339();
                MeetingIndicatorMonitorUpdate {
                    action: "show".to_string(),
                    event_id: Some(format!("ad-hoc-{}", platform)),
                    summary: Some(title),
                    start: Some(start),
                    end: Some(end),
                    platform: Some(platform.to_string()),
                    bounds: call_window.as_ref().and_then(|ctx| ctx.bounds.clone()),
                }
            } else {
                MeetingIndicatorMonitorUpdate {
                    action: "close".to_string(),
                    event_id: None,
                    summary: None,
                    start: None,
                    end: None,
                    platform: None,
                    bounds: None,
                }
            };

            let key = format!(
                "{}:{}",
                update.action,
                update.event_id.clone().unwrap_or_default()
            );
            if last_key.as_ref() != Some(&key) {
                let _ = app.emit("meeting-indicator-monitor-update", update);
                last_key = Some(key);
            }

            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }

        running_flag.store(false, Ordering::SeqCst);
    });
}

#[tauri::command]
fn update_source_folder(
    vault_id: String,
    source_id: String,
    folder: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();

    db_guard
        .update_source_folder(&source_id, folder.as_deref())
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
fn update_source_name(
    app_handle: AppHandle,
    vault_id: String,
    source_id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();

    db_guard
        .update_source_name(&source_id, &name)
        .map_err(|e| e.to_string())?;

    let mutation = realtime::SyncMessage::Source(realtime::SourceMutation {
        action: realtime::MutationAction::Update,
        vault_id: vault_id.clone(),
        source_id: source_id.clone(),
        data: Some(realtime::SourceData {
            name: name.clone(),
            updated_at: chrono::Utc::now().timestamp(),
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    Ok(())
}

#[tauri::command]
fn update_source_excluded_paths(
    vault_id: String,
    source_id: String,
    excluded_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();

    db_guard
        .update_source_excluded_paths(&source_id, &excluded_paths)
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
fn get_source_excluded_paths(
    vault_id: String,
    source_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();

    db_guard
        .get_source_excluded_paths(&source_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_all_folders(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let vector_db_guard = state.vector_db.lock().unwrap();
    let vector_db = vector_db_guard.as_ref().ok_or("Database not initialized")?;

    vector_db.get_all_folders().map_err(|e| e.to_string())
}

const ASSEMBLYAI_AUDIO_MIX_WINDOW_MS: u64 = 70;
const ASSEMBLYAI_AUDIO_MIX_HOLD_MS: u64 = 90;

struct PendingAssemblyAudioChunk {
    samples: Vec<f32>,
    source: audio::AudioSource,
    timestamp_ms: u64,
    received_at: tokio::time::Instant,
}

struct AssemblyAudioFrame {
    samples: Vec<f32>,
    source: transcription::AssemblyAIAudioSource,
}

#[derive(Default)]
struct AssemblyAudioMixer {
    mic: VecDeque<PendingAssemblyAudioChunk>,
    system: VecDeque<PendingAssemblyAudioChunk>,
}

impl AssemblyAudioMixer {
    fn push(&mut self, chunk: audio::AudioChunk) {
        let prepared_samples =
            transcription::prepare_audio_samples_for_assemblyai(chunk.samples, chunk.source);
        let pending = PendingAssemblyAudioChunk {
            samples: prepared_samples,
            source: chunk.source,
            timestamp_ms: chunk.timestamp_ms,
            received_at: tokio::time::Instant::now(),
        };

        match pending.source {
            audio::AudioSource::Microphone => self.mic.push_back(pending),
            audio::AudioSource::System => self.system.push_back(pending),
        }
    }

    fn has_pending(&self) -> bool {
        !self.mic.is_empty() || !self.system.is_empty()
    }

    fn next_flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.mic
            .front()
            .into_iter()
            .chain(self.system.front())
            .map(|chunk| {
                chunk.received_at + std::time::Duration::from_millis(ASSEMBLYAI_AUDIO_MIX_HOLD_MS)
            })
            .min()
    }

    fn next_frame(&mut self, now: tokio::time::Instant) -> Option<AssemblyAudioFrame> {
        match (self.mic.front(), self.system.front()) {
            (Some(mic), Some(system)) => {
                let delta_ms = mic.timestamp_ms.abs_diff(system.timestamp_ms);
                if delta_ms <= ASSEMBLYAI_AUDIO_MIX_WINDOW_MS {
                    let mic = self.mic.pop_front()?;
                    let system = self.system.pop_front()?;
                    return Some(AssemblyAudioFrame {
                        samples: mix_audio_samples(mic.samples, system.samples),
                        source: transcription::AssemblyAIAudioSource::Mixed,
                    });
                }

                if mic.timestamp_ms < system.timestamp_ms {
                    return self.pop_mic_frame();
                }
                return self.pop_system_frame();
            }
            (Some(mic), None) => {
                if now.duration_since(mic.received_at)
                    >= std::time::Duration::from_millis(ASSEMBLYAI_AUDIO_MIX_HOLD_MS)
                {
                    return self.pop_mic_frame();
                }
            }
            (None, Some(system)) => {
                if now.duration_since(system.received_at)
                    >= std::time::Duration::from_millis(ASSEMBLYAI_AUDIO_MIX_HOLD_MS)
                {
                    return self.pop_system_frame();
                }
            }
            (None, None) => {}
        }

        None
    }

    fn drain_next_frame(&mut self) -> Option<AssemblyAudioFrame> {
        match (self.mic.front(), self.system.front()) {
            (Some(mic), Some(system)) => {
                if mic.timestamp_ms <= system.timestamp_ms {
                    self.pop_mic_frame()
                } else {
                    self.pop_system_frame()
                }
            }
            (Some(_), None) => self.pop_mic_frame(),
            (None, Some(_)) => self.pop_system_frame(),
            (None, None) => None,
        }
    }

    fn pop_mic_frame(&mut self) -> Option<AssemblyAudioFrame> {
        let chunk = self.mic.pop_front()?;
        Some(AssemblyAudioFrame {
            samples: chunk.samples,
            source: transcription::AssemblyAIAudioSource::Microphone,
        })
    }

    fn pop_system_frame(&mut self) -> Option<AssemblyAudioFrame> {
        let chunk = self.system.pop_front()?;
        Some(AssemblyAudioFrame {
            samples: chunk.samples,
            source: transcription::AssemblyAIAudioSource::System,
        })
    }
}

fn mix_audio_samples(a: Vec<f32>, b: Vec<f32>) -> Vec<f32> {
    let max_len = a.len().max(b.len());
    let mut mixed = Vec::with_capacity(max_len);

    for i in 0..max_len {
        let sample = a.get(i).copied().unwrap_or(0.0) + b.get(i).copied().unwrap_or(0.0);
        mixed.push(sample.clamp(-1.0, 1.0));
    }

    mixed
}

#[cfg(test)]
mod assembly_audio_mixer_tests {
    use super::*;

    fn audio_chunk(
        source: audio::AudioSource,
        timestamp_ms: u64,
        samples: Vec<f32>,
    ) -> audio::AudioChunk {
        audio::AudioChunk {
            samples,
            source,
            timestamp_ms,
        }
    }

    #[test]
    fn mixer_combines_nearby_mic_and_system_chunks() {
        let mut mixer = AssemblyAudioMixer::default();
        mixer.push(audio_chunk(
            audio::AudioSource::Microphone,
            1_000,
            vec![0.1, 0.2],
        ));
        mixer.push(audio_chunk(
            audio::AudioSource::System,
            1_040,
            vec![0.3, -0.1],
        ));

        let frame = mixer
            .next_frame(tokio::time::Instant::now())
            .expect("nearby chunks should mix");

        assert_eq!(frame.source, transcription::AssemblyAIAudioSource::Mixed);
        assert_eq!(frame.samples, vec![0.4, 0.1]);
        assert!(!mixer.has_pending());
    }

    #[test]
    fn mixer_holds_unmatched_chunk_until_flush_deadline() {
        let mut mixer = AssemblyAudioMixer::default();
        mixer.push(audio_chunk(
            audio::AudioSource::Microphone,
            1_000,
            vec![0.1],
        ));
        let flush_at = mixer
            .next_flush_deadline()
            .expect("pending chunk should have a flush deadline");

        assert!(mixer
            .next_frame(flush_at - std::time::Duration::from_millis(1))
            .is_none());

        let frame = mixer
            .next_frame(flush_at)
            .expect("unmatched chunk should flush after hold window");

        assert_eq!(
            frame.source,
            transcription::AssemblyAIAudioSource::Microphone
        );
        assert_eq!(frame.samples, vec![0.1]);
        assert!(!mixer.has_pending());
    }
}

#[tauri::command]
async fn start_audio_capture(
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    debug!("start_audio_capture called");

    // Check if already capturing
    if state.is_capturing.load(Ordering::Relaxed) {
        eprintln!("[WARN] Audio capture already running");
        return Err("Audio capture already running".to_string());
    }

    state.is_capturing.store(true, Ordering::Relaxed);
    // Clear transcript on start
    if let Ok(mut transcript) = state.full_transcript.lock() {
        transcript.clear();
    }
    state
        .last_recommendation_word_count
        .store(0, Ordering::Relaxed);
    if let Ok(mut last_rec) = state.last_recommendation.lock() {
        last_rec.clear();
    }
    if let Ok(mut signature_history) = state.recommendation_signature_history.lock() {
        signature_history.clear();
    }

    let is_capturing = Arc::clone(&state.is_capturing);
    let device_name = Arc::clone(&state.device_name);
    let audio_level = Arc::clone(&state.audio_level);

    // Ensure the transcription module has live access to session DB + current session ID
    // for provider-turn upsert persistence.
    transcription::set_session_context_from_std(
        Arc::clone(&state.session_db),
        Arc::clone(&state.current_session_id),
    )
    .await;

    // Create separate channels for mic and system audio
    let (mic_tx, mut mic_rx) = mpsc::channel::<audio::AudioChunk>(100);
    let (system_tx, mut system_rx) = mpsc::channel::<audio::AudioChunk>(100);
    let (log_tx, mut log_rx) = mpsc::unbounded_channel::<String>();

    debug!("📡 Created new audio channels: mic_rx and system_rx ready to receive");

    // Spawn audio capture task with separate channels
    debug!("🎬 Spawning audio capture task...");
    tokio::spawn({
        let is_capturing_clone = Arc::clone(&is_capturing);
        let is_capturing_for_error = Arc::clone(&is_capturing);
        let device_name = Arc::clone(&device_name);
        let audio_level = Arc::clone(&audio_level);
        let app_handle_clone = app_handle.clone();
        async move {
            debug!("🎤 Audio capture task spawned, starting blocking task...");
            let result = tokio::task::spawn_blocking(move || {
                debug!("🔊 Calling audio::capture_audio...");
                audio::capture_audio(
                    mic_tx,
                    Some(system_tx), // Separate channel for system audio
                    is_capturing_clone,
                    device_name,
                    audio_level,
                )
            })
            .await;

            match result {
                Ok(Ok(())) => {
                    debug!("⛔ audio::capture_audio returned (should not happen unless stopped)");
                }
                Ok(Err(e)) => {
                    eprintln!("[ERROR] Audio capture failed: {}", e);
                    is_capturing_for_error.store(false, Ordering::Relaxed);
                    let _ = app_handle_clone.emit("audio-capture-error", e);
                }
                Err(e) => {
                    eprintln!("[ERROR] Audio capture thread panicked: {}", e);
                    is_capturing_for_error.store(false, Ordering::Relaxed);
                    let _ = app_handle_clone.emit(
                        "audio-capture-error",
                        format!("Audio capture thread panicked"),
                    );
                }
            }
            debug!("⛔ Audio capture task finished");
        }
    });

    // Spawn transcription processing task - merges mic and system audio streams
    debug!("🎬 Spawning transcription processing task...");
    tokio::spawn({
        let app_handle = app_handle.clone();
        let log_tx = log_tx.clone();
        async move {
            debug!("🔄 Transcription processing task started, entering main loop...");
            debug!("🎯 Transcription provider fixed to AssemblyAI streaming");
            let mut mixer = AssemblyAudioMixer::default();
            let mut mic_open = true;
            let mut system_open = true;

            loop {
                while let Some(frame) = mixer.next_frame(tokio::time::Instant::now()) {
                    if let Err(e) = transcription::send_chunk_to_assemblyai_streaming(
                        frame.samples,
                        frame.source,
                        Some(log_tx.clone()),
                        Some(app_handle.clone()),
                    )
                    .await
                    {
                        eprintln!("Transcription audio stream error: {}", e);
                        let _ = app_handle.emit("transcription-error", e.to_string());
                    }
                }

                if !mic_open && !system_open {
                    while let Some(frame) = mixer.drain_next_frame() {
                        if let Err(e) = transcription::send_chunk_to_assemblyai_streaming(
                            frame.samples,
                            frame.source,
                            Some(log_tx.clone()),
                            Some(app_handle.clone()),
                        )
                        .await
                        {
                            eprintln!("Transcription audio stream error: {}", e);
                            let _ = app_handle.emit("transcription-error", e.to_string());
                        }
                    }
                    debug!("❌ Both audio channels closed, exiting transcription loop");
                    break;
                }

                let has_pending = mixer.has_pending();
                let flush_at = mixer.next_flush_deadline().unwrap_or_else(|| {
                    tokio::time::Instant::now() + std::time::Duration::from_secs(60)
                });

                tokio::select! {
                    maybe_chunk = mic_rx.recv(), if mic_open => {
                        match maybe_chunk {
                            Some(chunk) => mixer.push(chunk),
                            None => mic_open = false,
                        }
                    }
                    maybe_chunk = system_rx.recv(), if system_open => {
                        match maybe_chunk {
                            Some(chunk) => mixer.push(chunk),
                            None => system_open = false,
                        }
                    }
                    _ = tokio::time::sleep_until(flush_at), if has_pending => {}
                }
            }
        }
    });

    // Spawn log forwarding task
    tokio::spawn({
        let app_handle = app_handle.clone();
        async move {
            while let Some(log_msg) = log_rx.recv().await {
                let _ = app_handle.emit("transcription-log", log_msg);
            }
        }
    });

    Ok(())
}

#[tauri::command]
async fn stop_audio_capture(
    state: State<'_, AppState>,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    // Idempotent stop: callers may race with status polling / error handlers.
    // Treat "already stopped" as success so the UI can always recover.
    let was_capturing = state.is_capturing.swap(false, Ordering::Relaxed);
    if was_capturing {
        debug!("Stopping audio capture...");
        // Give audio capture threads time to detect the flag change and stop
        // ScreenCaptureKit needs extra time to fully release resources
        debug!("Waiting for audio capture to stop...");
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    } else {
        debug!("stop_audio_capture called while not capturing; treating as success");
    }

    // Clean up AssemblyAI session if it exists (safe even if already stopped).
    // Bound the cleanup so the UI never hangs on stop.
    let cleanup_handle = app_handle.clone();
    if tokio::time::timeout(
        std::time::Duration::from_secs(5),
        transcription::stop_assemblyai_session_with_handle(Some(cleanup_handle)),
    )
    .await
    .is_err()
    {
        warn!("Timed out stopping AssemblyAI session; continuing stop_audio_capture");
    }

    debug!("Audio capture stopped successfully");
    Ok(())
}

#[tauri::command]
fn get_audio_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let is_capturing = state.is_capturing.load(Ordering::Relaxed);
    let device_name = state.device_name.lock().map_err(|e| e.to_string())?.clone();

    // Get current level and apply decay (90% per 100ms to prevent sticking at peaks)
    let current_level = state.audio_level.load(Ordering::Relaxed);
    let decayed_level = (current_level as f32 * 0.90) as u32;
    state.audio_level.store(decayed_level, Ordering::Relaxed);

    let test_mode = state.test_mode.load(Ordering::Relaxed);

    Ok(serde_json::json!({
        "is_capturing": is_capturing,
        "device_name": device_name,
        "audio_level": current_level,
        "test_mode": test_mode,
        "audio_source": "both", // Always capturing both
    }))
}

#[tauri::command]
fn get_default_input_device() -> Result<String, String> {
    use cpal::traits::{DeviceTrait, HostTrait};

    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "No default input device found".to_string())?;

    device.name().map_err(|e| e.to_string())
}

#[tauri::command]
fn open_sound_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.sound")
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("control")
            .arg("mmsys.cpl")
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("gnome-control-center")
            .arg("sound")
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
fn get_input_monitor_level(state: State<'_, AppState>) -> Result<u32, String> {
    let level = state.input_monitor_level.load(Ordering::Relaxed);
    // Apply decay
    let decayed_level = (level as f32 * 0.90) as u32;
    state
        .input_monitor_level
        .store(decayed_level, Ordering::Relaxed);
    Ok(level)
}

#[tauri::command]
async fn start_input_monitor(
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::StreamConfig;
    // Check if monitor is already running - prevent multiple streams
    if state.input_monitor_running.load(Ordering::Relaxed) {
        eprintln!("[INPUT MONITOR] Already running, skipping creation");
        return Ok(());
    }

    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "No default input device found".to_string())?;

    // Get and emit device name
    if let Ok(device_name) = device.name() {
        let _ = app_handle.emit("input-device-changed", device_name.clone());
        eprintln!("[INPUT MONITOR] Using device: {}", device_name);
    }

    let config: StreamConfig = device
        .default_input_config()
        .map_err(|e| e.to_string())?
        .into();

    let input_monitor_level = Arc::clone(&state.input_monitor_level);

    let stream = device
        .build_input_stream(
            &config,
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                // Calculate RMS level
                let sum: f32 = data.iter().map(|s| s * s).sum();
                let rms = (sum / data.len() as f32).sqrt();

                // Use decibel scaling like the main audio capture for consistency
                let level = if rms > 0.001 {
                    let db = 20.0 * rms.log10();
                    let normalized = ((db + 60.0) / 60.0).clamp(0.0, 1.0);
                    (normalized * 100.0) as u32
                } else {
                    0
                };

                // Use fetch_max to show peaks
                input_monitor_level.fetch_max(level, Ordering::Relaxed);
            },
            |err| {
                eprintln!("[INPUT MONITOR] Error: {}", err);
            },
            None,
        )
        .map_err(|e| e.to_string())?;

    stream.play().map_err(|e| e.to_string())?;

    // Mark as running
    state.input_monitor_running.store(true, Ordering::Relaxed);

    // Keep stream alive by forgetting it (will be cleaned up when app closes)
    std::mem::forget(stream);

    Ok(())
}

#[tauri::command]
async fn start_device_change_monitor(app_handle: AppHandle) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait};

    let app_handle_clone = app_handle.clone();

    tokio::spawn(async move {
        let mut last_device_name = String::new();

        // Get initial device name
        if let Some(device) = cpal::default_host().default_input_device() {
            if let Ok(name) = device.name() {
                last_device_name = name.clone();
                let _ = app_handle_clone.emit("input-device-changed", name);
            }
        }

        loop {
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;

            // Get current default device
            if let Some(device) = cpal::default_host().default_input_device() {
                if let Ok(current_name) = device.name() {
                    if current_name != last_device_name {
                        eprintln!(
                            "[DEVICE MONITOR] Device changed: {} -> {}",
                            last_device_name, current_name
                        );
                        last_device_name = current_name.clone();

                        // Only emit event to frontend - don't restart stream automatically
                        // The stream will be restarted when user opens the dropdown
                        let _ = app_handle_clone.emit("input-device-changed", current_name);
                    }
                }
            }
        }
    });

    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn list_audio_source_apps() -> Result<Vec<serde_json::Value>, String> {
    use screencapturekit::shareable_content::SCShareableContent;

    let content = SCShareableContent::get()
        .map_err(|e| format!("Failed to get shareable content: {:?}", e))?;

    let applications = content.applications();
    let mut app_list = Vec::new();

    for app in applications.iter() {
        let name = app.application_name();
        let bundle_id = app.bundle_identifier();
        app_list.push(serde_json::json!({
            "name": name,
            "bundle_id": bundle_id,
        }));
    }

    Ok(app_list)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn list_audio_source_apps() -> Result<Vec<serde_json::Value>, String> {
    Err("Application-specific audio capture is only available on macOS".to_string())
}

#[tauri::command]
async fn send_chat_message(
    message: String,
    conversation_history: Vec<chat::ChatMessage>,
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<String, String> {
    eprintln!("[DEBUG] send_chat_message called with message: {}", message);

    // Get current session ID
    let current_session_id = state
        .current_session_id
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or(None);

    // Save user message to database if we have an active session
    if let Some(ref session_id) = current_session_id {
        if let Ok(db_guard) = state.session_db.lock() {
            if let Some(ref db) = *db_guard {
                if let Err(e) =
                    db.save_chat_message(session_id, "user".to_string(), message.clone(), None)
                {
                    eprintln!("[ERROR] Failed to save user chat message to DB: {}", e);
                }
            }
        }
    }

    // Get current transcription
    let transcription = state
        .full_transcript
        .lock()
        .map_err(|_| "Failed to access transcription".to_string())?
        .clone();

    // Get recommendation history
    let recommendations = state
        .recommendation_history
        .lock()
        .map_err(|_| "Failed to access recommendations".to_string())?
        .clone();

    // Build full system prompt from core + user addendum
    let user_addendum = state
        .user_prompt_addendum
        .lock()
        .map_err(|_| "Failed to access system prompt".to_string())?
        .clone();
    let mut system_prompt = chat::build_full_system_prompt(&user_addendum);

    // Check for similar corrections from learning database (reinforcement learning)
    let correction_context = if let Ok(learning_db_guard) = state.learning_db.lock() {
        if let Some(ref learning_db) = *learning_db_guard {
            match learning_db.find_similar_corrections(&message, 3) {
                Ok(similar_corrections) if !similar_corrections.is_empty() => {
                    eprintln!(
                        "[LEARNING] Found {} similar corrections for query",
                        similar_corrections.len()
                    );
                    // Increment usage count for each correction that will be used
                    for sc in &similar_corrections {
                        let _ = learning_db.increment_usage(sc.correction.id);
                    }
                    learning::build_correction_context(&similar_corrections)
                }
                Ok(_) => {
                    eprintln!("[LEARNING] No similar corrections found");
                    None
                }
                Err(e) => {
                    eprintln!("[LEARNING] Error finding corrections: {}", e);
                    None
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    // Append correction context to system prompt if available
    if let Some(ref corrections) = correction_context {
        system_prompt.push_str(corrections);
        eprintln!("[LEARNING] Added correction context to system prompt");
    }

    eprintln!("[DEBUG] Transcription length: {}", transcription.len());
    eprintln!("[DEBUG] Recommendations count: {}", recommendations.len());

    // Check if vault manager is available
    let vaults_available = state
        .vault_manager
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|vm| vm.get_active_vault_id_for_chat().ok())
        })
        .flatten()
        .map(|id| !id.is_empty())
        .unwrap_or(false);
    eprintln!("[DEBUG] Vaults available for chat: {}", vaults_available);

    // Clone session DB and ID for the closure
    let session_db_for_response = Arc::clone(&state.session_db);
    let session_id_for_response = current_session_id;

    // Generate streaming response
    match chat::generate_streaming_chat_response(
        &message,
        conversation_history,
        &transcription,
        recommendations,
        &state.vault_manager,
        &system_prompt,
        Arc::clone(&state.session_db),
        None, // No view context for session chat
        |chunk| {
            // Emit chunk to frontend
            app_handle
                .emit("chat-stream-chunk", chunk)
                .map_err(|e| format!("Failed to emit chunk: {}", e).into())
        },
    )
    .await
    {
        Ok(response) => {
            eprintln!("[DEBUG] Generated streaming chat response");
            // Emit completion event
            let _ = app_handle.emit("chat-stream-done", ());

            // Save assistant response to database if we have an active session
            if let Some(ref session_id) = session_id_for_response {
                if let Ok(db_guard) = session_db_for_response.lock() {
                    if let Some(ref db) = *db_guard {
                        if let Err(e) = db.save_chat_message(
                            session_id,
                            "assistant".to_string(),
                            response.clone(),
                            None,
                        ) {
                            eprintln!("[ERROR] Failed to save assistant chat message to DB: {}", e);
                        }
                    }
                }
            }

            Ok(response)
        }
        Err(e) => {
            eprintln!("[ERROR] Failed to generate chat response: {}", e);
            let _ = app_handle.emit("chat-stream-error", format!("{}", e));
            Err(format!("Failed to generate response: {}", e))
        }
    }
}

#[tauri::command]
async fn send_account_chat_message(
    message: String,
    account_context: String,
    conversation_history: Vec<chat::ChatMessage>,
    account_id: String,
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<String, String> {
    eprintln!(
        "[DEBUG] send_account_chat_message called for account {} with message: {}",
        account_id, message
    );

    // Get transcriptions for this account
    let transcriptions_context = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        let owner_email = get_active_profile_email(&app_handle);

        match db.get_account_transcriptions(&account_id, owner_email.as_deref(), false) {
            Ok(session_transcriptions) => {
                let mut context_parts = Vec::new();
                for (session, transcriptions) in session_transcriptions {
                    let session_title = session
                        .calendar_event_summary
                        .or(session.title)
                        .unwrap_or_else(|| format!("Session {}", session.id));
                    let date = chrono::DateTime::from_timestamp(session.created_at, 0)
                        .map(|d| d.format("%Y-%m-%d").to_string())
                        .unwrap_or_default();

                    let transcript_text: String = transcriptions
                        .iter()
                        .map(|t| {
                            if !t.speaker.is_empty() {
                                format!("[{}]: {}", t.speaker, t.content)
                            } else {
                                t.content.clone()
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n");

                    // Limit each transcript to ~2000 chars to avoid context overflow
                    let truncated = if transcript_text.len() > 2000 {
                        format!("{}...[truncated]", &transcript_text[..2000])
                    } else {
                        transcript_text
                    };

                    context_parts.push(format!(
                        "--- {} ({}) ---\n{}",
                        session_title, date, truncated
                    ));
                }
                context_parts.join("\n\n")
            }
            Err(e) => {
                eprintln!("[WARN] Failed to get account transcriptions: {}", e);
                String::new()
            }
        }
    };

    // Generate streaming response with account context and transcriptions
    match chat::generate_account_chat_response(
        &message,
        &account_context,
        &transcriptions_context,
        conversation_history,
        &account_id,
        |chunk| {
            // Emit chunk to frontend with account-specific event
            app_handle
                .emit("account-chat-stream-chunk", chunk)
                .map_err(|e| format!("Failed to emit chunk: {}", e).into())
        },
    )
    .await
    {
        Ok(response) => {
            eprintln!("[DEBUG] Generated account chat response");
            let _ = app_handle.emit("account-chat-stream-done", ());
            Ok(response)
        }
        Err(e) => {
            eprintln!("[ERROR] Failed to generate account chat response: {}", e);
            let _ = app_handle.emit("account-chat-stream-error", format!("{}", e));
            Err(format!("Failed to generate response: {}", e))
        }
    }
}

fn chat_stream_event_name(event: &'static str, stream_id: Option<&str>) -> Cow<'static, str> {
    match stream_id.filter(|id| !id.is_empty()) {
        Some(stream_id) => Cow::Owned(format!("{event}:{stream_id}")),
        None => Cow::Borrowed(event),
    }
}

/// Standalone documentation chat - no session context, just doc search
/// Optional view_context provides information about the user's current view (e.g. account details, session info)
#[tauri::command]
async fn doc_chat(
    message: String,
    history: Vec<chat::ChatMessage>,
    view_context: Option<String>,
    stream_id: Option<String>,
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<String, String> {
    eprintln!("[DEBUG] doc_chat called with message: {}", message);
    if let Some(ref ctx) = view_context {
        eprintln!("[DEBUG] doc_chat view_context: {} chars", ctx.len());
    }

    // Build full system prompt from core + user addendum
    let user_addendum = state
        .user_prompt_addendum
        .lock()
        .map_err(|_| "Failed to access system prompt".to_string())?
        .clone();
    let system_prompt = chat::build_full_system_prompt(&user_addendum);

    let stream_id = stream_id.as_deref();
    let chunk_event = chat_stream_event_name("chat-stream-chunk", stream_id);

    // Generate streaming response with view context (no transcription/recommendations)
    match chat::generate_streaming_chat_response(
        &message,
        history,
        "",     // No transcription context
        vec![], // No recommendations
        &state.vault_manager,
        &system_prompt,
        Arc::clone(&state.session_db),
        view_context,
        |chunk| {
            app_handle
                .emit(&chunk_event, chunk)
                .map_err(|e| format!("Failed to emit chunk: {}", e).into())
        },
    )
    .await
    {
        Ok(response) => {
            eprintln!("[DEBUG] Generated doc chat response");
            let _ = app_handle.emit(&chat_stream_event_name("chat-stream-done", stream_id), ());
            Ok(response)
        }
        Err(e) => {
            eprintln!("[ERROR] Failed to generate doc chat response: {}", e);
            let _ = app_handle.emit(
                &chat_stream_event_name("chat-stream-error", stream_id),
                format!("{}", e),
            );
            Err(format!("Failed to generate response: {}", e))
        }
    }
}

/// Agent chat with tool-calling support (search docs, create talk tracks, etc.)
#[tauri::command]
async fn agent_chat(
    message: String,
    history: Vec<chat::ChatMessage>,
    view_context: Option<String>,
    account_id: Option<String>,
    stream_id: Option<String>,
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<String, String> {
    eprintln!("[AGENT] Starting chat turn");

    // Enrich view context with session data when the user is viewing a session
    let view_context = {
        let mut vc = view_context.unwrap_or_default();
        // Parse session ID from view context like "The user is viewing a session (ID: 123)."
        if let Some(session_id) = extract_session_id_from_context(&vc) {
            eprintln!(
                "[AGENT] Detected session context, enriching with session data for session {}",
                session_id
            );
            let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
            if let Some(db) = db_guard.as_ref() {
                // Fetch transcript
                if let Ok(transcriptions) = db.get_session_transcriptions(&session_id) {
                    if !transcriptions.is_empty() {
                        let mut transcript_text = String::new();
                        for t in &transcriptions {
                            if !t.speaker.is_empty() {
                                transcript_text
                                    .push_str(&format!("[{}]: {}\n", t.speaker, t.content));
                            } else {
                                transcript_text.push_str(&format!("{}\n", t.content));
                            }
                        }
                        let transcript_excerpt =
                            agent::transcript_excerpt_for_context(&transcript_text);
                        vc.push_str(&format!(
                            "\n\n### Session Transcript ({} segments)\n{}",
                            transcriptions.len(),
                            transcript_excerpt
                        ));
                    }
                }

                // Fetch recommendations
                if let Ok(recommendations) = db.get_session_recommendations(&session_id) {
                    if !recommendations.is_empty() {
                        vc.push_str(&format!(
                            "\n\n### AI Recommendations ({} total)\n",
                            recommendations.len()
                        ));
                        for r in recommendations.iter().take(10) {
                            let content: String = r.content.chars().take(300).collect();
                            vc.push_str(&format!("- {}\n", content));
                        }
                    }
                }

                // Fetch session note (include note ID so the agent can update it)
                if let Ok(Some(note)) = db.get_session_note(&session_id) {
                    let title_str = note.title.as_deref().unwrap_or("Untitled");
                    let markdown = crate::agent::lexical_to_markdown(&note.content);
                    let note_preview: String = markdown.chars().take(2000).collect();
                    vc.push_str(&format!(
                        "\n\n### Session Notes (Note ID: {}, Title: \"{}\")\n{}",
                        note.id, title_str, note_preview
                    ));
                    if markdown.len() > 2000 {
                        vc.push_str("...[truncated]");
                    }
                }
            }
        }
        if vc.is_empty() {
            None
        } else {
            Some(vc)
        }
    };

    let user_addendum = state
        .user_prompt_addendum
        .lock()
        .map_err(|_| "Failed to access system prompt".to_string())?
        .clone();

    let system_prompt = format!(
        "{}\n\n\
        You are Ida, an AI assistant embedded in a sales workspace. You have access to tools that let you:\n\
        - Search indexed documentation and knowledge bases\n\
        - Create new talk track documents\n\
        - List, read, and update existing talk tracks\n\
        - Search and look up account information\n\
        - Access session data including transcripts, chat history, and recommendations\n\
        - Read and update session notes\n\
        - Read and update account notes\n\n\
        IMPORTANT GUIDELINES:\n\
        - Use tools when the user asks you to perform actions or when you need to look up information.\n\
        - TALK TRACK UPDATE RULES (CRITICAL):\n\
          1. If the Current View Context shows the user is viewing/editing a talk track with an ID, that IS the talk track they are referring to. Use get_talk_track to read it, then update_talk_track to modify it. Do NOT create a new one. Do NOT call list_talk_tracks.\n\
          2. If there is NO active talk track in the view context, and the user says \"update\", \"modify\", \"add to\", or \"edit\" a talk track, call list_talk_tracks FIRST to find the matching one by name/topic.\n\
          3. If a matching talk track exists, use get_talk_track to read it, then update_talk_track to modify it. NEVER create a duplicate.\n\
          4. Only use create_talk_track when there is no active talk track in context AND list_talk_tracks confirms no existing talk track covers the topic.\n\
        - When updating a talk track, ALWAYS read it first with get_talk_track, then provide the FULL updated content \
        (existing content + your changes) to update_talk_track. The content replaces the entire document.\n\
        - SESSION NOTE UPDATE RULES (CRITICAL):\n\
          1. The Current View Context may include a preview of the session note with its Note ID. When updating, pass this note_id to update_session_note.\n\
          2. ALWAYS call get_session_note FIRST to get the full current content before calling update_session_note — even if you see a note preview in the context.\n\
          3. Merge your changes with the existing content. The content you provide to update_session_note REPLACES the entire note.\n\
          4. When the user says \"update session notes with X\", read the note first, then write back the existing content PLUS the new content.\n\
        - When the user asks about \"what was discussed\", \"the transcript\", or \"what happened in the meeting\", use get_session_data to retrieve the full session including transcript.\n\
        - When the user asks what \"I\" or \"me\" promised, use the Current user identity in the view context to match transcript speaker labels. Only attribute commitments that speaker explicitly made.\n\
        - For meeting follow-up questions, give a concise checklist of explicit commitments. Include a deadline only when stated, and do not turn another speaker's request or suggestion into the user's promise.\n\
        - When the user refers to \"account notes\" or notes for an account, use get_account_notes first. Do NOT use search_docs for account notes unless the user explicitly asks for indexed documentation, citations, or source URLs. For read-only requests like summaries, Mermaid charts, diagrams, or comparisons, answer in chat after reading the notes and do not create or update talk tracks/notes.\n\
        - When updating any note, ALWAYS read it first, then provide the FULL updated content (existing + your changes). The content replaces the entire document.\n\
        - When creating or updating talk tracks, write comprehensive, polished markdown. Use ## and ### headings for sections, \
        bullet points for lists, numbered lists for sequential steps, **bold** for key terms, and [text](url) for source links. \
        The content should read like a professional internal document — well-organized, scannable, and thorough.\n\
        - When searching docs, synthesize the results into a clear, actionable response.\n\
        SOURCE CITATION OVERRIDE (this overrides any earlier instruction about not including sources):\n\
        - When the user asks you to reference docs, cite sources, include references, or write something based on documentation, \
        you MUST include a **Sources** section at the end of your response with the source URLs returned by search_docs.\n\
        - The words \"source\", \"destination\", or \"reference\" in a chart/diagram/Mermaid request are diagram terms, not a documentation request, unless the user explicitly asks for docs, citations, or source URLs.\n\
        - Format each source as: - [Title — Heading](url)\n\
        - When writing talk tracks based on documentation, embed source references inline AND include a Sources section at the end of the talk track content.\n\
        RESPONSE STYLE AFTER TOOL CALLS:\n\
        - Only confirm an update when the corresponding write tool actually succeeded in this run (for example, update_session_note for session notes, update_account_note for account notes). If no successful write tool ran, do NOT claim the update happened.\n\
        - After a successful write tool, respond with a brief, friendly confirmation (e.g., \"I've updated the session notes with the meeting overview.\"). Do NOT repeat or echo the note content back in your chat response. Do NOT include the raw tool result text.\n\
        - After executing search_docs, synthesize the results into a helpful response — do not just dump the raw search results.",
        chat::build_full_system_prompt(&user_addendum)
    );

    let vault_manager = Arc::clone(&state.vault_manager);
    let session_db = Arc::clone(&state.session_db);
    let oauth_access_token = oauth::get_valid_access_token(&app_handle).await.ok();
    let app_handle_clone = app_handle.clone();
    let app_handle_done = app_handle.clone();
    let app_handle_events = app_handle.clone();
    let stream_id = stream_id.as_deref();
    let tool_status_event = chat_stream_event_name("agent-tool-status", stream_id);
    let chunk_event = chat_stream_event_name("chat-stream-chunk", stream_id);

    match agent::run_agent_loop(
        &message,
        history,
        view_context,
        account_id.as_deref(),
        &system_prompt,
        oauth_access_token.as_deref(),
        &vault_manager,
        &session_db,
        |status| {
            app_handle_clone
                .emit(&tool_status_event, status)
                .map_err(|e| format!("Failed to emit tool status: {}", e).into())
        },
        |chunk| {
            app_handle
                .emit(&chunk_event, chunk)
                .map_err(|e| format!("Failed to emit chunk: {}", e).into())
        },
        |tool_name, result| {
            // Emit live-update events when tools successfully modify data
            let is_success = !result.starts_with("Failed") && !result.starts_with("Database not");
            match tool_name {
                "update_talk_track" | "create_talk_track" if is_success => {
                    emit_unit_event_all_windows(&app_handle_events, "talk-tracks-updated");
                }
                "update_session_note" if is_success => {
                    emit_unit_event_all_windows(&app_handle_events, "session-notes-updated");
                }
                "update_account_note" if is_success => {
                    emit_unit_event_all_windows(&app_handle_events, "account-notes-updated");
                }
                _ => {}
            }
        },
        |refs| {
            if refs.as_array().is_some_and(|items| !items.is_empty()) {
                let _ = app_handle_events.emit(
                    &tool_status_event,
                    serde_json::json!({"type":"research_references","references":refs}),
                );
            }
        },
    )
    .await
    {
        Ok(response) => {
            let _ =
                app_handle_done.emit(&chat_stream_event_name("chat-stream-done", stream_id), ());
            Ok(response)
        }
        Err(e) => {
            eprintln!("[AGENT] Error: {}", e);
            let _ = app_handle_done.emit(
                &chat_stream_event_name("chat-stream-error", stream_id),
                format!("{}", e),
            );
            Err(format!("Agent error: {}", e))
        }
    }
}

/// Docs-only semantic search — skips all tool calls and LLM, returns raw search results with sources
#[tauri::command]
async fn docs_only_search(
    query: String,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<DocsSearchResult>, String> {
    let limit = limit.unwrap_or(8);

    // Get active vault ID
    let vault_id = state
        .vault_manager
        .lock()
        .map_err(|_| "Failed to access vault manager".to_string())?
        .as_ref()
        .and_then(|vm| vm.get_active_vault_id_for_chat().ok())
        .flatten()
        .unwrap_or_default();

    if vault_id.is_empty() {
        return Ok(vec![]);
    }

    // Generate embedding for the query
    let query_embedding = crate::vectordb::generate_embedding(&query)
        .await
        .map_err(|e| format!("Failed to generate embedding: {}", e))?;

    // Search in the active vault using hybrid search
    let results = state
        .vault_manager
        .lock()
        .map_err(|_| "Failed to access vault manager".to_string())?
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?
        .search_single_vault_hybrid(&query, query_embedding, &vault_id, limit)
        .map_err(|e| format!("Search failed: {}", e))?;

    Ok(results
        .into_iter()
        .map(|r| DocsSearchResult {
            title: r.title,
            heading: r.heading,
            content: r.content,
            url: r.url,
            file_path: r.file_path,
            score: r.score,
        })
        .collect())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct DocsSearchResult {
    title: String,
    heading: String,
    content: String,
    url: Option<String>,
    file_path: String,
    score: f32,
}

/// Generate chat suggestions based on indexed documentation content
#[tauri::command]
async fn generate_chat_suggestions(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    eprintln!("[DEBUG] generate_chat_suggestions called");

    // Get sample content from indexed docs
    let sample_content = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;

        match manager_guard.as_ref() {
            Some(vm) => vm
                .get_sample_chunk_info_for_chat(10)
                .map_err(|e| format!("Failed to get sample content: {}", e))?,
            None => return Ok(vec![]), // No vaults configured
        }
    };

    // If no indexed docs, return empty (frontend will show defaults)
    if sample_content.is_empty() {
        eprintln!("[DEBUG] No indexed documentation found");
        return Ok(vec![]);
    }

    // Build context from samples
    let doc_context: String = sample_content
        .iter()
        .take(8)
        .map(|(title, heading, preview)| {
            format!(
                "- {} > {}: {}",
                title,
                heading,
                preview.chars().take(100).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    eprintln!(
        "[DEBUG] Built context from {} samples",
        sample_content.len()
    );

    // Call Groq to generate suggestions
    let prompt = format!(
        r#"Based on this indexed documentation content, generate exactly 3 short, specific questions a user might ask. Each question should be 5-10 words and directly relate to the documentation topics shown.

Documentation samples:
{}

Return ONLY a JSON array of 3 question strings, like: ["Question 1?", "Question 2?", "Question 3?"]
No other text, just the JSON array."#,
        doc_context
    );

    let messages = vec![chat::ChatMessage {
        role: "user".to_string(),
        content: prompt,
    }];

    #[derive(serde::Serialize)]
    struct ChatRequest {
        model: String,
        messages: Vec<chat::ChatMessage>,
        temperature: f32,
        max_tokens: u32,
    }

    let request = ChatRequest {
        model: chat::GROQ_FAST_MODEL.to_string(),
        messages,
        temperature: 0.7,
        max_tokens: 200,
    };

    let response = proxy::proxy_post_json(proxy::endpoints::GROQ_CHAT, &request, None)
        .await
        .map_err(|e| format!("Failed to call Groq: {}", e))?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("Groq API error: {}", error_text));
    }

    #[derive(serde::Deserialize)]
    struct Choice {
        message: ChoiceMessage,
    }

    #[derive(serde::Deserialize)]
    struct ChoiceMessage {
        content: String,
    }

    #[derive(serde::Deserialize)]
    struct ChatResponse {
        choices: Vec<Choice>,
    }

    let chat_response: ChatResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    let content = chat_response
        .choices
        .first()
        .map(|c| c.message.content.clone())
        .unwrap_or_default();

    eprintln!("[DEBUG] Groq response: {}", content);

    // Parse the JSON array from the response
    let suggestions: Vec<String> = serde_json::from_str(&content).unwrap_or_else(|_| {
        // Try to extract questions if JSON parsing fails
        content
            .lines()
            .filter(|l| l.contains('?'))
            .take(3)
            .map(|l| {
                l.trim()
                    .trim_matches(|c| c == '"' || c == '[' || c == ']' || c == ',')
                    .to_string()
            })
            .collect()
    });

    eprintln!("[DEBUG] Generated {} suggestions", suggestions.len());
    Ok(suggestions)
}

// ==================== Doc Chat Thread Commands ====================

#[tauri::command]
async fn create_doc_chat_thread(state: State<'_, AppState>, title: String) -> Result<i64, String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let thread_id = db
        .create_doc_chat_thread(title, &active_vault_id)
        .map_err(|e| format!("Failed to create thread: {}", e))?;

    eprintln!("[DOC_CHAT] Created thread {}", thread_id);
    Ok(thread_id)
}

#[tauri::command]
async fn get_doc_chat_threads(
    state: State<'_, AppState>,
) -> Result<Vec<sessions::DocChatThread>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_doc_chat_threads()
        .map_err(|e| format!("Failed to get threads: {}", e))
}

#[tauri::command]
async fn get_doc_chat_thread(
    state: State<'_, AppState>,
    thread_id: i64,
) -> Result<sessions::DocChatThread, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_doc_chat_thread(thread_id)
        .map_err(|e| format!("Failed to get thread: {}", e))
}

#[tauri::command]
async fn update_doc_chat_thread_title(
    state: State<'_, AppState>,
    thread_id: i64,
    title: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.update_doc_chat_thread_title(thread_id, title)
        .map_err(|e| format!("Failed to update thread title: {}", e))
}

#[tauri::command]
async fn delete_doc_chat_thread(state: State<'_, AppState>, thread_id: i64) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.delete_doc_chat_thread(thread_id)
        .map_err(|e| format!("Failed to delete thread: {}", e))?;

    eprintln!("[DOC_CHAT] Deleted thread {}", thread_id);
    Ok(())
}

#[tauri::command]
async fn add_doc_chat_message(
    state: State<'_, AppState>,
    thread_id: i64,
    role: String,
    content: String,
) -> Result<i64, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.add_doc_chat_message(thread_id, role, content)
        .map_err(|e| format!("Failed to add message: {}", e))
}

#[tauri::command]
async fn get_doc_chat_messages(
    state: State<'_, AppState>,
    thread_id: i64,
) -> Result<Vec<sessions::DocChatMessage>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_doc_chat_messages(thread_id)
        .map_err(|e| format!("Failed to get messages: {}", e))
}

#[tauri::command]
async fn update_doc_chat_message(
    state: State<'_, AppState>,
    message_id: i64,
    content: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.update_doc_chat_message(message_id, content)
        .map_err(|e| format!("Failed to update message: {}", e))
}

// ===== Talk Tracks Commands =====

#[tauri::command]
async fn create_talk_track(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    title: String,
) -> Result<String, String> {
    ensure_subscription_allows_talk_track_writes(&app_handle, state.inner()).await?;

    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let sync_record = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let talk_track_id = db
            .create_talk_track_for_vault(title, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to create talk track: {}", e))?;

        db.get_talk_track_sync_record_for_vault(&talk_track_id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to get talk track for sync: {}", e))?
    };

    let id = sync_record.id.clone();
    let mutation = realtime::SyncMessage::TalkTrack(realtime::TalkTrackMutation {
        action: realtime::MutationAction::Create,
        id: sync_record.id.clone(),
        data: Some(realtime::TalkTrackData {
            title: sync_record.title.clone(),
            content: sync_record.content.clone(),
            icon: sync_record.icon.clone(),
            sort_order: sync_record.sort_order as i32,
            vault_id: sync_record.vault_id.clone(),
            crdt_state: sync_record.crdt_state.clone(),
            created_at: sync_record.created_at,
            updated_at: sync_record.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    // Spawn sync mutation so it doesn't block the command return
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(id)
}

#[tauri::command]
async fn list_talk_tracks(state: State<'_, AppState>) -> Result<Vec<sessions::TalkTrack>, String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let Some(db) = db_guard.as_ref() else {
        debug!("list_talk_tracks requested before session DB initialization; returning empty list");
        return Ok(Vec::new());
    };

    db.list_talk_tracks_for_vault(Some(active_vault_id.as_str()))
        .map_err(|e| format!("Failed to list talk tracks: {}", e))
}

#[tauri::command]
async fn get_talk_track(
    state: State<'_, AppState>,
    id: String,
) -> Result<sessions::TalkTrack, String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_talk_track_for_vault(&id, Some(active_vault_id.as_str()))
        .map_err(|e| format!("Failed to get talk track: {}", e))
}

#[tauri::command]
async fn update_talk_track_title(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    title: String,
) -> Result<(), String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let sync_record = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let changed = db
            .update_talk_track_title_for_vault(&id, title, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to update talk track title: {}", e))?;

        if !changed {
            return Ok(());
        }

        db.get_talk_track_sync_record_for_vault(&id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to get talk track for sync: {}", e))?
    };

    let mutation = realtime::SyncMessage::TalkTrack(realtime::TalkTrackMutation {
        action: realtime::MutationAction::Update,
        id: sync_record.id,
        data: Some(realtime::TalkTrackData {
            title: sync_record.title,
            content: sync_record.content,
            icon: sync_record.icon,
            sort_order: sync_record.sort_order as i32,
            vault_id: sync_record.vault_id,
            crdt_state: sync_record.crdt_state,
            created_at: sync_record.created_at,
            updated_at: sync_record.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn update_talk_track_icon(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    icon: Option<String>,
) -> Result<(), String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let sync_record = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let changed = db
            .update_talk_track_icon_for_vault(&id, icon, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to update talk track icon: {}", e))?;

        if !changed {
            return Ok(());
        }

        db.get_talk_track_sync_record_for_vault(&id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to get talk track for sync: {}", e))?
    };

    let mutation = realtime::SyncMessage::TalkTrack(realtime::TalkTrackMutation {
        action: realtime::MutationAction::Update,
        id: sync_record.id,
        data: Some(realtime::TalkTrackData {
            title: sync_record.title,
            content: sync_record.content,
            icon: sync_record.icon,
            sort_order: sync_record.sort_order as i32,
            vault_id: sync_record.vault_id,
            crdt_state: sync_record.crdt_state,
            created_at: sync_record.created_at,
            updated_at: sync_record.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "talk-tracks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn update_talk_track_content(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    content: String,
) -> Result<(), String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    debug!(
        talk_track_id = %id,
        content_len = content.len(),
        active_vault_id = ?active_vault_id,
        "[talk-track-trace] update_talk_track_content command received"
    );
    let sync_record = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let changed = db
            .update_talk_track_content_for_vault(&id, content, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to update talk track content: {}", e))?;

        if !changed {
            debug!(
                talk_track_id = %id,
                "[talk-track-trace] update_talk_track_content no-op (content unchanged or track missing)"
            );
            return Ok(());
        }

        let record = db
            .get_talk_track_sync_record_for_vault(&id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to get talk track for sync: {}", e))?;

        debug!(
            talk_track_id = %id,
            persisted_len = record.content.len(),
            updated_at = record.updated_at,
            "[talk-track-trace] update_talk_track_content persisted locally"
        );

        record
    };

    let mutation = realtime::SyncMessage::TalkTrack(realtime::TalkTrackMutation {
        action: realtime::MutationAction::Update,
        id: sync_record.id,
        data: Some(realtime::TalkTrackData {
            title: sync_record.title,
            content: sync_record.content,
            icon: sync_record.icon,
            sort_order: sync_record.sort_order as i32,
            vault_id: sync_record.vault_id,
            crdt_state: sync_record.crdt_state,
            created_at: sync_record.created_at,
            updated_at: sync_record.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "talk-tracks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn delete_talk_track(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let cloud_id = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let sync_record = db
            .get_talk_track_sync_record_for_vault(&id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to get talk track for sync: {}", e))?;

        db.delete_talk_track_for_vault(&id, Some(active_vault_id.as_str()))
            .map_err(|e| format!("Failed to delete talk track: {}", e))?;

        sync_record.id
    };

    let mutation = realtime::SyncMessage::TalkTrack(realtime::TalkTrackMutation {
        action: realtime::MutationAction::Delete,
        id: cloud_id,
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "talk-tracks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn reorder_talk_tracks(state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.reorder_talk_tracks_for_vault(ids, Some(active_vault_id.as_str()))
        .map_err(|e| format!("Failed to reorder talk tracks: {}", e))
}

#[tauri::command]
async fn generate_chat_title(
    user_message: String,
    assistant_response: String,
) -> Result<String, String> {
    eprintln!("[DOC_CHAT] Generating title for chat...");

    let title = chat::generate_chat_title(&user_message, &assistant_response)
        .await
        .map_err(|e| format!("Failed to generate title: {}", e))?;

    eprintln!("[DOC_CHAT] Generated title: {}", title);
    Ok(title)
}

#[tauri::command]
async fn index_documents(
    docs_path: String,
    folder: Option<String>,
    vault_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    eprintln!("[DEBUG] index_documents called with path: {}", docs_path);

    let path = std::path::PathBuf::from(&docs_path);
    if !path.exists() {
        return Err(format!("Path does not exist: {}", docs_path));
    }

    let docs_base_url = state
        .docs_base_url
        .lock()
        .map(|url| url.clone())
        .map_err(|_| "Failed to access docs base URL".to_string())?;

    // Scan and parse documents - use an inferred docs root as base for relative paths
    // This ensures only relative paths like "subdir/file.md" are stored, not full absolute paths
    // If a docs base URL is set and a parent "docs"/"documentation" folder exists, use that as base
    let effective_base = if docs_base_url
        .as_deref()
        .map(|u| !u.trim().is_empty())
        .unwrap_or(false)
    {
        docs::find_docs_root_dir(&path).unwrap_or_else(|| path.clone())
    } else {
        path.clone()
    };
    app_handle
        .emit("indexing-status", "Scanning documents...")
        .ok();
    let chunks =
        docs::scan_docs_directory_with_base(&path, Some(&effective_base), docs_base_url.as_deref())
            .map_err(|e| format!("Failed to scan documents: {}", e))?;

    eprintln!("[DEBUG] Found {} chunks", chunks.len());
    app_handle
        .emit(
            "indexing-status",
            format!("Found {} document chunks", chunks.len()),
        )
        .ok();

    if chunks.is_empty() {
        return Err("No markdown files found in directory".to_string());
    }

    // Further chunk large documents with semantic chunking
    let chunking_config = docs::ChunkingConfig::default();
    let mut all_chunks = Vec::new();
    for chunk in chunks {
        let sub_chunks = docs::chunk_large_content(&chunk, &chunking_config);
        all_chunks.extend(sub_chunks);
    }

    eprintln!("[DEBUG] After chunking: {} total chunks", all_chunks.len());

    // Get the vault database
    let (db, target_vault_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        // Use specified vault or default indexing vault
        let target_vault_id = match vault_id {
            Some(id) => id,
            None => manager
                .get_default_indexing_vault_id()
                .map_err(|e| format!("Failed to get default vault: {}", e))?,
        };

        let vault_db = manager
            .get_vault_db(&target_vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;

        eprintln!("[DEBUG] Using vault {} for indexing", target_vault_id);
        (vault_db, target_vault_id)
    };

    // Create documentation source record
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    let folder_name = std::path::Path::new(&docs_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&docs_path)
        .to_string();

    let source_id = format!("folder-{}", uuid::Uuid::now_v7());
    let source = vectordb::DocumentationSource {
        id: source_id.clone(),
        source_type: "folder".to_string(),
        name: folder_name,
        url: docs_base_url.clone(),
        file_path: Some(docs_path.clone()),
        chunk_count: all_chunks.len() as i64,
        created_at: now,
        updated_at: now,
        synced_to_cloud: false,
        org_id: None,
        status: "indexing".to_string(),
        is_cloud_source: false,
        created_by: None,
        folder: folder,
        excluded_paths: vec![],
    };

    {
        let db_guard = db.lock().unwrap();
        db_guard
            .create_source(&source)
            .map_err(|e| format!("Failed to create source record: {}", e))?;

        // Queue chunks for resumable indexing
        db_guard
            .queue_pending_chunks(&source_id, &all_chunks)
            .map_err(|e| format!("Failed to queue chunks: {}", e))?;
    }

    // Process chunks with resumability support
    let result = process_pending_chunks(&app_handle, &db, &source_id, all_chunks.clone()).await;

    match result {
        Ok(message) => {
            app_handle.emit("indexing-status", "").ok();

            // Publish this source immediately so other devices can fetch/apply in realtime
            // without waiting for the periodic background sync cycle.
            // Non-fatal if not authenticated or user lacks write access.
            {
                let sync_handle = app_handle.clone();
                let sync_vault_id = target_vault_id.clone();
                let sync_source_id = source_id.clone();
                tauri::async_runtime::spawn(async move {
                    let state = sync_handle.state::<AppState>();
                    match crate::sync::push_source_to_cloud_internal(
                        sync_handle.clone(),
                        &state,
                        sync_vault_id,
                        sync_source_id,
                    )
                    .await
                    {
                        Ok(_) => {
                            emit_unit_event_all_windows(&sync_handle, "sources-updated");
                        }
                        Err(error) => {
                            tracing::debug!(error = %error, "Skipping immediate source publish after indexing");
                        }
                    }
                });
            }

            Ok(message)
        }
        Err(e) => {
            // Check if any chunks were successfully indexed
            let chunks_indexed = {
                let db_guard = db.lock().unwrap();
                db_guard.sync_source_chunk_count(&source_id).unwrap_or(0)
            };

            if chunks_indexed == 0 {
                // No chunks were indexed - delete the orphaned source
                eprintln!(
                    "[DEBUG] Embedding failed with no chunks indexed - removing source {}",
                    source_id
                );
                let db_guard = db.lock().unwrap();
                db_guard.clear_pending_chunks(&source_id).ok();
                db_guard.delete_source(&source_id).ok();
            }
            // If some chunks were indexed, keep the source for resume

            app_handle
                .emit("indexing-status", format!("Error: {}", e))
                .ok();
            app_handle.emit("pending-indexing-updated", ()).ok();
            Err(e)
        }
    }
}

/// Process pending chunks with batch embedding (used for both initial indexing and resume)
async fn process_pending_chunks(
    app_handle: &AppHandle,
    db: &std::sync::Arc<std::sync::Mutex<vectordb::VectorDB>>,
    source_id: &str,
    chunks: Vec<docs::DocumentChunk>,
) -> Result<String, String> {
    let total = chunks.len();

    // Process in batches for progress updates and to avoid memory issues
    const BATCH_SIZE: usize = 100;

    let mut processed = 0;

    for batch_start in (0..chunks.len()).step_by(BATCH_SIZE) {
        let batch_end = (batch_start + BATCH_SIZE).min(chunks.len());
        let batch_chunks = &chunks[batch_start..batch_end];

        app_handle
            .emit(
                "indexing-status",
                format!("Processing: {}/{} chunks", batch_end, total),
            )
            .ok();

        // Texts are automatically truncated by generate_embeddings_batch
        let texts: Vec<String> = batch_chunks
            .iter()
            .map(|chunk| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
            .collect();

        let embeddings = vectordb::generate_embeddings_batch(&texts)
            .await
            .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

        // Insert chunks with their embeddings
        for (chunk, embedding) in batch_chunks.iter().zip(embeddings.into_iter()) {
            {
                let db_guard = db.lock().unwrap();
                db_guard
                    .insert_chunk(chunk, embedding, Some(source_id))
                    .map_err(|e| format!("Failed to insert chunk: {}", e))?;

                // Remove from pending queue after successful insert
                db_guard
                    .remove_pending_chunk(&chunk.id)
                    .map_err(|e| format!("Failed to remove pending chunk: {}", e))?;
            }
            processed += 1;
        }

        // Flush and emit progress after each batch
        {
            let db_guard = db.lock().unwrap();
            db_guard
                .flush()
                .map_err(|e| format!("Failed to flush database: {}", e))?;
        }
        app_handle
            .emit(
                "indexing-status",
                format!("Saved: {}/{} chunks", processed, total),
            )
            .ok();
        eprintln!("[DEBUG] Processed and saved {}/{} chunks", processed, total);
    }

    // Final cleanup
    {
        let db_guard = db.lock().unwrap();
        // Clear any remaining pending chunks for this source (shouldn't be any)
        db_guard.clear_pending_chunks(source_id).ok();
        // Sync source chunk count from actual database count
        let actual_count = db_guard
            .sync_source_chunk_count(source_id)
            .unwrap_or(total as i64);
        // Mark source as ready so background sync can upload it (chunks+embeddings)
        // and other machines can pull without re-generating embeddings.
        db_guard.update_source_status(source_id, "ready").ok();
        eprintln!("[DEBUG] Synced source chunk count to {}", actual_count);
    }

    // Kick a background sync immediately so the newly-ready source uploads without
    // waiting for the 5-minute background sync interval.
    // Non-fatal if user isn't authenticated or sync is disabled.
    {
        let sync_handle = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let state = sync_handle.state::<AppState>();
            let _ = crate::sync::trigger_sync_internal(
                sync_handle.clone(),
                &state,
                true,
                crate::sync::SyncTriggerSource::Background,
            )
            .await;
        });
    }
    eprintln!(
        "[DEBUG] All {} chunks indexed and flushed successfully",
        total
    );

    let stats = {
        let db_guard = db.lock().unwrap();
        db_guard.get_stats().ok()
    };

    let message = if let Some(stats) = stats {
        format!(
            "Successfully indexed {} chunks from {} files",
            stats.total_chunks, stats.total_files
        )
    } else {
        format!("Successfully indexed {} chunks", total)
    };

    app_handle.emit("indexing-status", &message).ok();
    emit_unit_event_all_windows(&app_handle, "sources-updated");
    eprintln!("[DEBUG] {}", message);

    Ok(message)
}

/// Check for incomplete indexing jobs and return info about them
#[tauri::command]
async fn check_pending_indexing(
    _app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    // Use a set to deduplicate by source_id
    let mut seen_sources: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut results = Vec::new();

    let manager_guard = state.vault_manager.lock().unwrap();
    if let Some(manager) = manager_guard.as_ref() {
        // Check each vault for pending chunks
        let vaults = manager.list_vaults().unwrap_or_default();
        for vault in vaults {
            if let Ok(db) = manager.get_vault_db(&vault.id) {
                let db_guard = db.lock().unwrap();
                if let Ok(pending) = db_guard.get_sources_with_pending_chunks() {
                    for (source_id, pending_count) in pending {
                        // Skip if we've already seen this source
                        if seen_sources.contains(&source_id) {
                            continue;
                        }
                        if let Ok(Some(src)) = db_guard.get_source(&source_id) {
                            seen_sources.insert(source_id.clone());
                            // completed = total chunks - pending chunks
                            let completed = (src.chunk_count - pending_count).max(0);
                            results.push(serde_json::json!({
                                "source_id": source_id,
                                "source_name": src.name,
                                "source_type": src.source_type,
                                "pending_count": pending_count,
                                "completed_count": completed,
                                "total_count": src.chunk_count,
                                "vault_id": vault.id,
                                "vault_name": vault.name,
                            }));
                        }
                    }
                }
            }
        }
    }

    if !results.is_empty() {
        for r in &results {
            eprintln!(
                "[DEBUG] Pending source: {} - pending={}, completed={}, total={}",
                r["source_name"], r["pending_count"], r["completed_count"], r["total_count"]
            );
        }
        eprintln!(
            "[DEBUG] Found {} sources with pending indexing",
            results.len()
        );
    }

    Ok(results)
}

/// Resume incomplete indexing for a specific source
#[tauri::command]
async fn resume_pending_indexing(
    source_id: String,
    vault_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    eprintln!("[DEBUG] Resuming indexing for source: {}", source_id);

    // Get the appropriate database + vault id
    let (db, target_vault_id): (std::sync::Arc<std::sync::Mutex<vectordb::VectorDB>>, String) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let target_vault_id = match vault_id.as_ref() {
            Some(vid) => vid.clone(),
            None => manager
                .get_default_indexing_vault_id()
                .map_err(|e| format!("Failed to get default vault: {}", e))?,
        };

        let vault_db = manager
            .get_vault_db(&target_vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;

        (vault_db, target_vault_id)
    };

    // Get pending chunks
    let pending_chunks = {
        let db_guard = db.lock().unwrap();
        db_guard
            .get_pending_chunks(&source_id)
            .map_err(|e| format!("Failed to get pending chunks: {}", e))?
    };

    if pending_chunks.is_empty() {
        // No pending chunks, just update status
        let db_guard = db.lock().unwrap();
        db_guard.update_source_status(&source_id, "ready").ok();
        return Ok("No pending chunks to process".to_string());
    }

    app_handle
        .emit(
            "indexing-status",
            format!(
                "Resuming indexing: {} pending chunks...",
                pending_chunks.len()
            ),
        )
        .ok();

    // Convert to docs::DocumentChunk
    let chunks: Vec<docs::DocumentChunk> = pending_chunks
        .into_iter()
        .map(|c| docs::DocumentChunk {
            id: c.id,
            file_path: c.file_path,
            url: c.url,
            title: c.title,
            heading: c.heading,
            content: c.content,
            chunk_index: c.chunk_index,
            metadata: None,
        })
        .collect();

    // Process with the shared function
    let result = process_pending_chunks(&app_handle, &db, &source_id, chunks).await;

    match result {
        Ok(message) => {
            app_handle.emit("indexing-status", "").ok();

            // Publish this source immediately so other devices can fetch/apply in realtime
            // without waiting for the periodic background sync cycle.
            // Non-fatal if not authenticated or user lacks write access.
            {
                let sync_handle = app_handle.clone();
                let sync_vault_id = target_vault_id.clone();
                let sync_source_id = source_id.clone();
                tauri::async_runtime::spawn(async move {
                    let state = sync_handle.state::<AppState>();
                    match crate::sync::push_source_to_cloud_internal(
                        sync_handle.clone(),
                        &state,
                        sync_vault_id,
                        sync_source_id,
                    )
                    .await
                    {
                        Ok(_) => {
                            emit_unit_event_all_windows(&sync_handle, "sources-updated");
                        }
                        Err(error) => {
                            tracing::debug!(error = %error, "Skipping immediate source publish after resume");
                        }
                    }
                });
            }

            Ok(message)
        }
        Err(e) => {
            app_handle
                .emit("indexing-status", format!("Resume failed: {}", e))
                .ok();
            Err(e)
        }
    }
}

/// Cancel pending indexing for a source (removes pending chunks)
#[tauri::command]
async fn cancel_pending_indexing(
    source_id: String,
    vault_id: Option<String>,
    _app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    // Get the appropriate database
    let db: std::sync::Arc<std::sync::Mutex<vectordb::VectorDB>> = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        match vault_id.as_ref() {
            Some(vid) => manager
                .get_vault_db(vid)
                .map_err(|e| format!("Failed to get vault database: {}", e))?,
            None => manager
                .get_vault_db(
                    &manager
                        .get_default_indexing_vault_id()
                        .map_err(|e| format!("Failed to get default vault: {}", e))?,
                )
                .map_err(|e| format!("Failed to get vault database: {}", e))?,
        }
    };

    let db_guard = db.lock().unwrap();

    // Clear pending chunks
    db_guard
        .clear_pending_chunks(&source_id)
        .map_err(|e| format!("Failed to clear pending chunks: {}", e))?;

    // Update status based on whether any chunks were indexed
    let chunk_count = db_guard
        .get_source(&source_id)
        .ok()
        .flatten()
        .map(|s| s.chunk_count)
        .unwrap_or(0);

    let status = if chunk_count > 0 { "ready" } else { "error" };
    db_guard.update_source_status(&source_id, status).ok();

    Ok(format!("Cancelled pending indexing for source"))
}

#[derive(Debug, Deserialize)]
struct GoogleDriveFileMetadata {
    name: Option<String>,
    #[serde(rename = "webViewLink")]
    web_view_link: Option<String>,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDriveOwner {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    email_address: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDriveDocListItem {
    id: String,
    name: Option<String>,
    #[serde(default)]
    web_view_link: Option<String>,
    #[serde(default)]
    modified_time: Option<String>,
    #[serde(default)]
    owners: Vec<GoogleDriveOwner>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDriveDocListResponse {
    #[serde(default)]
    files: Vec<GoogleDriveDocListItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDocPickerItem {
    id: String,
    name: String,
    web_view_link: String,
    modified_time: Option<String>,
    owner_display: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GooglePickerConfig {
    api_key: String,
    app_id: Option<String>,
    oauth_client_id: Option<String>,
}

#[tauri::command]
fn get_google_picker_config() -> Result<GooglePickerConfig, String> {
    let api_key = std::env::var("DESKTOP_GOOGLE_API_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "DESKTOP_GOOGLE_API_KEY is not configured".to_string())?;

    let oauth_client_id = std::env::var("DESKTOP_OAUTH2_CLIENT_ID")
        .ok()
        .or_else(|| option_env!("DESKTOP_OAUTH2_CLIENT_ID").map(|value| value.to_string()))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let app_id = oauth_client_id.as_ref().and_then(|client_id| {
        client_id
            .split('-')
            .next()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    });

    Ok(GooglePickerConfig {
        api_key,
        app_id,
        oauth_client_id,
    })
}

#[tauri::command]
async fn search_google_docs_files(
    app_handle: AppHandle,
    query: Option<String>,
    page_size: Option<u32>,
) -> Result<Vec<GoogleDocPickerItem>, String> {
    let access_token = oauth::get_valid_access_token(&app_handle)
        .await
        .map_err(|e| format!("Google authentication required: {}", e))?;

    let mut q_parts = vec![
        "mimeType='application/vnd.google-apps.document'".to_string(),
        "trashed=false".to_string(),
    ];

    if let Some(raw) = query {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let escaped = trimmed.replace('\\', "\\\\").replace('\'', "\\'");
            q_parts.push(format!("name contains '{}'", escaped));
        }
    }

    let page_size = page_size.unwrap_or(25).clamp(1, 100).to_string();
    let q = q_parts.join(" and ");

    let client = reqwest::Client::new();
    let response = client
        .get("https://www.googleapis.com/drive/v3/files")
        .bearer_auth(access_token)
        .query(&[
            ("q", q.as_str()),
            (
                "fields",
                "files(id,name,webViewLink,modifiedTime,owners(displayName,emailAddress))",
            ),
            ("orderBy", "modifiedTime desc"),
            ("pageSize", page_size.as_str()),
            ("supportsAllDrives", "true"),
            ("includeItemsFromAllDrives", "true"),
            ("corpora", "allDrives"),
        ])
        .send()
        .await
        .map_err(|e| format!("Failed to query Google Drive files: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response
            .text()
            .await
            .unwrap_or_else(|_| "Unable to read error response".to_string());
        return Err(format!(
            "Google Drive files query failed ({}): {}",
            status, body
        ));
    }

    let payload = response
        .json::<GoogleDriveDocListResponse>()
        .await
        .map_err(|e| format!("Failed to parse Google Drive files list: {}", e))?;

    let results = payload
        .files
        .into_iter()
        .map(|file| {
            let owner_display = file.owners.first().and_then(|owner| {
                owner
                    .display_name
                    .clone()
                    .or_else(|| owner.email_address.clone())
            });
            GoogleDocPickerItem {
                id: file.id.clone(),
                name: file
                    .name
                    .unwrap_or_else(|| format!("Google Doc {}", &file.id)),
                web_view_link: file.web_view_link.unwrap_or_else(|| {
                    format!("https://docs.google.com/document/d/{}/edit", file.id)
                }),
                modified_time: file.modified_time,
                owner_display,
            }
        })
        .collect();

    Ok(results)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsDocument {
    title: Option<String>,
    body: Option<GoogleDocsBody>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsBody {
    content: Vec<GoogleDocsStructuralElement>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsStructuralElement {
    #[serde(default)]
    paragraph: Option<GoogleDocsParagraph>,
    #[serde(default)]
    table: Option<GoogleDocsTable>,
    #[serde(default)]
    table_of_contents: Option<GoogleDocsTableOfContents>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsParagraph {
    #[serde(default)]
    elements: Vec<GoogleDocsParagraphElement>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsParagraphElement {
    #[serde(default)]
    text_run: Option<GoogleDocsTextRun>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsTextRun {
    #[serde(default)]
    content: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsTable {
    #[serde(default)]
    table_rows: Vec<GoogleDocsTableRow>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsTableRow {
    #[serde(default)]
    table_cells: Vec<GoogleDocsTableCell>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsTableCell {
    #[serde(default)]
    content: Vec<GoogleDocsStructuralElement>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GoogleDocsTableOfContents {
    #[serde(default)]
    content: Vec<GoogleDocsStructuralElement>,
}

fn append_google_docs_text(elements: &[GoogleDocsStructuralElement], output: &mut String) {
    for element in elements {
        if let Some(paragraph) = &element.paragraph {
            for part in &paragraph.elements {
                if let Some(text_run) = &part.text_run {
                    if let Some(content) = &text_run.content {
                        output.push_str(content);
                    }
                }
            }
        }

        if let Some(table) = &element.table {
            for row in &table.table_rows {
                for cell in &row.table_cells {
                    append_google_docs_text(&cell.content, output);
                }
            }
        }

        if let Some(toc) = &element.table_of_contents {
            append_google_docs_text(&toc.content, output);
        }
    }
}

async fn fetch_google_doc_via_docs_api(
    client: &reqwest::Client,
    doc_id: &str,
    access_token: &str,
) -> Result<(String, String), String> {
    let docs_url = format!("https://docs.googleapis.com/v1/documents/{}", doc_id);
    let response = client
        .get(&docs_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch document from Google Docs API: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response
            .text()
            .await
            .unwrap_or_else(|_| "Unable to read error response".to_string());
        return Err(format!(
            "Google Docs API request failed ({}): {}",
            status, body
        ));
    }

    let doc = response
        .json::<GoogleDocsDocument>()
        .await
        .map_err(|e| format!("Failed to parse Google Docs API response: {}", e))?;

    let title = doc
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Google Doc")
        .to_string();

    let mut text = String::new();
    if let Some(body) = doc.body {
        append_google_docs_text(&body.content, &mut text);
    }

    if text.trim().is_empty() {
        return Err("Google Docs API returned empty content".to_string());
    }

    Ok((title, text))
}

async fn fetch_google_doc_via_drive_export(
    client: &reqwest::Client,
    doc_id: &str,
    access_token: &str,
) -> Result<(String, String, String), String> {
    let metadata_url = format!(
        "https://www.googleapis.com/drive/v3/files/{}?fields=name,webViewLink,mimeType",
        doc_id
    );

    let metadata_response = client
        .get(&metadata_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch Google Doc metadata: {}", e))?;

    if !metadata_response.status().is_success() {
        let status = metadata_response.status();
        let body = metadata_response
            .text()
            .await
            .unwrap_or_else(|_| "Unable to read error response".to_string());
        return Err(format!(
            "Google Drive API metadata request failed ({}): {}",
            status, body
        ));
    }

    let metadata = metadata_response
        .json::<GoogleDriveFileMetadata>()
        .await
        .map_err(|e| format!("Failed to parse Google Doc metadata: {}", e))?;

    if metadata
        .mime_type
        .as_deref()
        .map(|m| m != "application/vnd.google-apps.document")
        .unwrap_or(false)
    {
        return Err("The provided URL is not a Google Docs document".to_string());
    }

    let export_url = format!(
        "https://www.googleapis.com/drive/v3/files/{}/export?mimeType=text/plain",
        doc_id
    );

    let export_response = client
        .get(&export_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to export Google Doc: {}", e))?;

    if !export_response.status().is_success() {
        let status = export_response.status();
        let body = export_response
            .text()
            .await
            .unwrap_or_else(|_| "Unable to read error response".to_string());
        return Err(format!(
            "Google Drive API export request failed ({}): {}",
            status, body
        ));
    }

    let doc_text = export_response
        .text()
        .await
        .map_err(|e| format!("Failed to read Google Doc content: {}", e))?;

    if doc_text.trim().is_empty() {
        return Err("Google Doc appears to be empty".to_string());
    }

    let doc_title = metadata
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Google Doc")
        .to_string();

    let canonical_url = metadata
        .web_view_link
        .clone()
        .unwrap_or_else(|| format!("https://docs.google.com/document/d/{}/edit", doc_id));

    Ok((doc_title, doc_text, canonical_url))
}

fn extract_google_doc_id(google_doc_url: &str) -> Option<String> {
    let parsed = url::Url::parse(google_doc_url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host != "docs.google.com" {
        return None;
    }

    let segments: Vec<&str> = parsed.path_segments()?.collect();
    if !segments.contains(&"document") {
        return None;
    }

    let d_index = segments.iter().position(|segment| *segment == "d")?;
    let doc_id = segments.get(d_index + 1)?.trim();
    if doc_id.is_empty() {
        return None;
    }

    Some(doc_id.to_string())
}

#[tauri::command]
async fn index_google_doc(
    google_doc_url: String,
    folder: Option<String>,
    vault_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let doc_id = extract_google_doc_id(&google_doc_url)
        .ok_or_else(|| "Please provide a valid Google Doc URL".to_string())?;

    app_handle
        .emit("indexing-status", "Fetching Google Doc metadata...")
        .ok();

    let mut access_token = oauth::get_valid_access_token(&app_handle)
        .await
        .map_err(|e| {
            format!(
                "Google authentication required before indexing Google Docs: {}",
                e
            )
        })?;

    let client = reqwest::Client::new();

    app_handle
        .emit("indexing-status", "Exporting Google Doc content...")
        .ok();

    let drive_attempt = fetch_google_doc_via_drive_export(&client, &doc_id, &access_token).await;

    let (doc_title, doc_text, canonical_url) = match drive_attempt {
        Ok(result) => result,
        Err(drive_error) => {
            app_handle
                .emit("indexing-status", "Drive API failed, trying Docs API...")
                .ok();

            // Refresh token once before fallback to maximize success for stale sessions.
            access_token = oauth::get_valid_access_token(&app_handle)
                .await
                .map_err(|e| format!("Failed to refresh Google access token: {}", e))?;

            match fetch_google_doc_via_docs_api(&client, &doc_id, &access_token).await {
                Ok((title, text)) => {
                    let url = format!("https://docs.google.com/document/d/{}/edit", doc_id);
                    (title, text, url)
                }
                Err(docs_error) => {
                    return Err(format!(
                        "Failed to access this Google Doc. Drive error: {}. Docs error: {}. This usually means the signed-in Google account cannot access the file or needs updated OAuth scopes. Please sign out/in and ensure the doc is shared with your current account.",
                        drive_error, docs_error
                    ));
                }
            }
        }
    };

    let chunk = docs::DocumentChunk {
        id: format!("gdoc_{}", uuid::Uuid::now_v7()),
        file_path: format!("google-doc/{}", doc_id),
        url: Some(canonical_url.clone()),
        title: doc_title.clone(),
        heading: "Google Doc".to_string(),
        content: doc_text,
        chunk_index: 0,
        metadata: None,
    };

    let chunking_config = docs::ChunkingConfig::default();
    let chunks = docs::chunk_large_content(&chunk, &chunking_config);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let source_id = format!("google-doc-{}", uuid::Uuid::now_v7());

    let (db, target_vault_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let target_vault_id = match vault_id {
            Some(id) => id,
            None => manager
                .get_default_indexing_vault_id()
                .map_err(|e| format!("Failed to get default vault: {}", e))?,
        };

        let vault_db = manager
            .get_vault_db(&target_vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;

        (vault_db, target_vault_id)
    };

    // Create source up front so the UI can show indexing/failure state.
    let source = vectordb::DocumentationSource {
        id: source_id.clone(),
        source_type: "google-doc".to_string(),
        name: doc_title.clone(),
        url: Some(canonical_url.clone()),
        file_path: Some(format!("google-doc/{}", doc_id)),
        chunk_count: chunks.len() as i64,
        created_at: now,
        updated_at: now,
        synced_to_cloud: false,
        org_id: None,
        status: "indexing".to_string(),
        is_cloud_source: false,
        created_by: None,
        folder: folder.clone(),
        excluded_paths: vec![],
    };

    {
        let db_guard = db.lock().unwrap();
        db_guard
            .create_source(&source)
            .map_err(|e| format!("Failed to create source record: {}", e))?;
    }
    emit_unit_event_all_windows(&app_handle, "sources-updated");

    app_handle
        .emit(
            "indexing-status",
            format!("Generating embeddings for {} chunk(s)...", chunks.len()),
        )
        .ok();

    let texts: Vec<String> = chunks
        .iter()
        .map(|chunk| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
        .collect();

    let app_handle_clone = app_handle.clone();
    let progress_callback = Box::new(move |processed: usize, total: usize| {
        app_handle_clone
            .emit(
                "indexing-progress",
                serde_json::json!({
                    "current": processed,
                    "total": total,
                    "message": format!("Generating embeddings: {}/{}", processed, total)
                }),
            )
            .ok();
    });

    let embeddings =
        match vectordb::generate_embeddings_batch_with_progress(&texts, progress_callback).await {
            Ok(embeddings) => embeddings,
            Err(e) => {
                let db_guard = db.lock().unwrap();
                let _ = db_guard.update_source_status(&source_id, "error");
                emit_unit_event_all_windows(&app_handle, "sources-updated");
                return Err(format!("Failed to generate embeddings: {}", e));
            }
        };

    app_handle
        .emit(
            "indexing-progress",
            serde_json::json!({
                "current": 0,
                "total": 0,
                "message": ""
            }),
        )
        .ok();

    app_handle
        .emit(
            "indexing-status",
            format!("Inserting {} chunk(s)...", chunks.len()),
        )
        .ok();

    for (chunk, embedding) in chunks.iter().zip(embeddings.into_iter()) {
        let db_guard = db.lock().unwrap();
        if let Err(e) = db_guard.insert_chunk(chunk, embedding, Some(&source_id)) {
            let _ = db_guard.update_source_status(&source_id, "error");
            emit_unit_event_all_windows(&app_handle, "sources-updated");
            return Err(format!("Failed to insert chunk: {}", e));
        }
    }

    app_handle.emit("indexing-status", "Saving to disk...").ok();
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .flush()
            .map_err(|e| format!("Failed to flush database: {}", e))?;
        let _ = db_guard.sync_source_chunk_count(&source_id);
    }

    let message = format!(
        "Successfully indexed Google Doc '{}' ({} chunk(s))",
        doc_title,
        chunks.len()
    );
    app_handle.emit("indexing-status", &message).ok();
    emit_unit_event_all_windows(&app_handle, "sources-updated");
    app_handle.emit("indexing-status", "").ok();

    {
        let sync_handle = app_handle.clone();
        let sync_vault_id = target_vault_id.clone();
        let sync_source_id = source_id.clone();
        tauri::async_runtime::spawn(async move {
            let state = sync_handle.state::<AppState>();
            match crate::sync::push_source_to_cloud_internal(
                sync_handle.clone(),
                &state,
                sync_vault_id,
                sync_source_id,
            )
            .await
            {
                Ok(_) => {
                    emit_unit_event_all_windows(&sync_handle, "sources-updated");
                }
                Err(error) => {
                    tracing::debug!(error = %error, "Skipping immediate Google Doc publish after indexing");
                }
            }
        });
    }

    Ok(message)
}

#[tauri::command]
async fn ingest_url_docs(
    url: String,
    max_pages: Option<usize>,
    use_sitemap: Option<bool>,
    folder: Option<String>,
    vault_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    eprintln!("[DEBUG] ingest_url_docs called with URL: {}", url);

    // Validate URL
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL must start with http:// or https://".to_string());
    }

    // Determine crawl mode
    let crawl_mode = match use_sitemap {
        Some(true) => crawler::CrawlMode::Sitemap,
        Some(false) => crawler::CrawlMode::Recursive,
        None => crawler::CrawlMode::Auto, // Default: try sitemap first, fall back to recursive
    };

    // Configure crawler
    let config = crawler::CrawlerConfig {
        max_pages: max_pages.unwrap_or(100),
        max_depth: 10,
        same_domain_only: true,
        require_base_path: true,
        user_agent: "Ida Documentation Crawler/1.0".to_string(),
        request_delay_ms: 300,
        crawl_mode,
        respect_robots_txt: true,
    };

    eprintln!(
        "[DEBUG] Crawler config: max_pages={}, max_depth={}, mode={:?}",
        config.max_pages, config.max_depth, config.crawl_mode
    );

    // Create crawler
    app_handle
        .emit(
            "indexing-status",
            format!("Starting web crawler for: {}", url),
        )
        .ok();
    let mut crawler = crawler::WebCrawler::new(&url, config)
        .map_err(|e| format!("Failed to initialize crawler: {}", e))?;

    // Crawl the website
    app_handle
        .emit("indexing-status", "Crawling documentation pages...")
        .ok();
    let chunks = crawler
        .crawl()
        .await
        .map_err(|e| format!("Failed to crawl website: {}", e))?;

    eprintln!("[DEBUG] Crawled {} chunks", chunks.len());

    if chunks.is_empty() {
        return Err("No content extracted from website".to_string());
    }

    app_handle
        .emit(
            "indexing-status",
            format!("Extracted {} document chunks", chunks.len()),
        )
        .ok();

    // Further chunk large documents with semantic chunking
    let chunking_config = docs::ChunkingConfig::default();
    let mut all_chunks = Vec::new();
    for chunk in chunks {
        let sub_chunks = docs::chunk_large_content(&chunk, &chunking_config);
        all_chunks.extend(sub_chunks);
    }

    eprintln!("[DEBUG] After chunking: {} total chunks", all_chunks.len());

    // Get the vault database + vault id
    let (db, target_vault_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let target_vault_id = match vault_id {
            Some(id) => id,
            None => manager
                .get_default_indexing_vault_id()
                .map_err(|e| format!("Failed to get default vault: {}", e))?,
        };

        let vault_db = manager
            .get_vault_db(&target_vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;

        eprintln!("[DEBUG] Using vault {} for indexing", target_vault_id);
        (vault_db, target_vault_id)
    };

    // Generate embeddings FIRST before creating any database records
    // This ensures we don't leave orphaned sources if embedding fails
    app_handle
        .emit(
            "indexing-status",
            format!("Generating embeddings for {} chunks...", all_chunks.len()),
        )
        .ok();

    let texts: Vec<String> = all_chunks
        .iter()
        .map(|chunk| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
        .collect();

    // Use progress-reporting version of embeddings generation
    let app_handle_clone = app_handle.clone();
    let progress_callback = Box::new(move |processed: usize, total: usize| {
        app_handle_clone
            .emit(
                "indexing-progress",
                serde_json::json!({
                    "current": processed,
                    "total": total,
                    "message": format!("Generating embeddings: {}/{}", processed, total)
                }),
            )
            .ok();
    });

    let embeddings = vectordb::generate_embeddings_batch_with_progress(&texts, progress_callback)
        .await
        .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

    // Clear progress after completion
    app_handle
        .emit(
            "indexing-progress",
            serde_json::json!({
                "current": 0,
                "total": 0,
                "message": ""
            }),
        )
        .ok();

    // Only create source record AFTER embeddings succeed
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    // Extract source name from first page title, falling back to domain name
    let source_name = all_chunks
        .first()
        .map(|c| c.title.trim().to_string())
        .filter(|t| !t.is_empty() && t != "Untitled")
        .unwrap_or_else(|| {
            url::Url::parse(&url)
                .ok()
                .and_then(|u| u.host_str().map(|s| s.to_string()))
                .unwrap_or_else(|| url.clone())
        });

    // Normalize folder: treat empty/whitespace as None.
    // For URL sources, we do NOT auto-assign a folder when none is selected.
    let effective_folder = folder.and_then(|f| {
        let trimmed = f.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });

    let source_id = format!("url-{}", uuid::Uuid::now_v7());
    let source = vectordb::DocumentationSource {
        id: source_id.clone(),
        source_type: "url".to_string(),
        name: source_name,
        url: Some(url.clone()),
        file_path: None,
        chunk_count: all_chunks.len() as i64,
        created_at: now,
        updated_at: now,
        synced_to_cloud: false,
        org_id: None,
        status: "indexing".to_string(),
        is_cloud_source: false,
        created_by: None,
        folder: effective_folder,
        excluded_paths: vec![],
    };

    {
        let db_guard = db.lock().unwrap();
        db_guard
            .create_source(&source)
            .map_err(|e| format!("Failed to create source record: {}", e))?;
    }

    app_handle
        .emit(
            "indexing-status",
            format!("Inserting {} chunks into index...", all_chunks.len()),
        )
        .ok();

    for (i, (chunk, embedding)) in all_chunks.iter().zip(embeddings.into_iter()).enumerate() {
        {
            let db_guard = db.lock().unwrap();
            db_guard
                .insert_chunk(chunk, embedding, Some(&source_id))
                .map_err(|e| format!("Failed to insert chunk {}: {}", i + 1, e))?;
        }

        if (i + 1) % 50 == 0 {
            let db_guard = db.lock().unwrap();
            db_guard
                .flush()
                .map_err(|e| format!("Failed to flush database: {}", e))?;
            app_handle
                .emit(
                    "indexing-status",
                    format!("Saved: {}/{} chunks", i + 1, all_chunks.len()),
                )
                .ok();
            eprintln!("[DEBUG] Flushed {} chunks to disk", i + 1);
        }
    }

    // Final flush to ensure all data is persisted
    app_handle
        .emit("indexing-status", "Final flush to disk...")
        .ok();
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .flush()
            .map_err(|e| format!("Failed to flush database: {}", e))?;
    }
    eprintln!(
        "[DEBUG] All {} chunks indexed and flushed successfully",
        all_chunks.len()
    );

    // Update source status to ready
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .update_source_chunk_count(&source_id, all_chunks.len() as i64)
            .ok();
        db_guard.update_source_status(&source_id, "ready").ok();
    }

    // Publish this source immediately so other devices can fetch/apply in realtime
    // without waiting for the periodic background sync cycle.
    // Non-fatal if not authenticated or user lacks write access.
    {
        let sync_handle = app_handle.clone();
        let sync_vault_id = target_vault_id.clone();
        let sync_source_id = source_id.clone();
        tauri::async_runtime::spawn(async move {
            let state = sync_handle.state::<AppState>();
            match crate::sync::push_source_to_cloud_internal(
                sync_handle.clone(),
                &state,
                sync_vault_id,
                sync_source_id,
            )
            .await
            {
                Ok(_) => {
                    emit_unit_event_all_windows(&sync_handle, "sources-updated");
                }
                Err(error) => {
                    tracing::debug!(error = %error, "Skipping immediate URL source publish after indexing");
                }
            }
        });
    }

    // Kick a background sync immediately so the newly-ready source uploads without
    // waiting for the 5-minute background sync interval.
    // Non-fatal if user isn't authenticated or sync is disabled.
    {
        let sync_handle = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let state = sync_handle.state::<AppState>();
            let _ = crate::sync::trigger_sync_internal(
                sync_handle.clone(),
                &state,
                true,
                crate::sync::SyncTriggerSource::Background,
            )
            .await;
        });
    }

    let stats = {
        let db_guard = db.lock().unwrap();
        db_guard.get_stats().ok()
    };

    let message = if let Some(stats) = stats {
        format!(
            "Successfully indexed {} chunks from {} pages",
            stats.total_chunks, stats.total_files
        )
    } else {
        format!("Successfully indexed {} chunks", all_chunks.len())
    };

    app_handle.emit("indexing-status", &message).ok();
    emit_unit_event_all_windows(&app_handle, "sources-updated");
    eprintln!("[DEBUG] {}", message);

    // Clear indexing status
    app_handle.emit("indexing-status", "").ok();

    Ok(message)
}

#[tauri::command]
async fn index_text_snippet(
    title: String,
    text: String,
    folder: Option<String>,
    vault_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    eprintln!("[DEBUG] index_text_snippet called with title: {}", title);

    if text.trim().is_empty() {
        return Err("Text cannot be empty".to_string());
    }

    // Create a document chunk from the pasted text
    let chunk = docs::DocumentChunk {
        id: format!("snippet_{}", uuid::Uuid::now_v7()),
        file_path: format!("pasted/{}", title),
        url: None,
        title: title.clone(),
        heading: "User Snippet".to_string(),
        content: text.clone(),
        chunk_index: 0,
        metadata: None,
    };

    // Further chunk if the text is large with semantic chunking
    let chunking_config = docs::ChunkingConfig::default();
    let chunks = docs::chunk_large_content(&chunk, &chunking_config);
    eprintln!("[DEBUG] Created {} chunk(s) from pasted text", chunks.len());

    // Get the vault database + vault id
    let (db, target_vault_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let target_vault_id = match vault_id {
            Some(id) => id,
            None => manager
                .get_default_indexing_vault_id()
                .map_err(|e| format!("Failed to get default vault: {}", e))?,
        };

        let vault_db = manager
            .get_vault_db(&target_vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;

        eprintln!("[DEBUG] Using vault {} for indexing", target_vault_id);
        (vault_db, target_vault_id)
    };

    // Generate embeddings FIRST before creating any database records
    // This ensures we don't leave orphaned sources if embedding fails
    app_handle
        .emit(
            "indexing-status",
            format!("Generating embeddings for {} chunk(s)...", chunks.len()),
        )
        .ok();

    let texts: Vec<String> = chunks
        .iter()
        .map(|chunk| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
        .collect();

    // Use progress-reporting version of embeddings generation
    let app_handle_clone = app_handle.clone();
    let progress_callback = Box::new(move |processed: usize, total: usize| {
        app_handle_clone
            .emit(
                "indexing-progress",
                serde_json::json!({
                    "current": processed,
                    "total": total,
                    "message": format!("Generating embeddings: {}/{}", processed, total)
                }),
            )
            .ok();
    });

    let embeddings = vectordb::generate_embeddings_batch_with_progress(&texts, progress_callback)
        .await
        .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

    // Clear progress after completion
    app_handle
        .emit(
            "indexing-progress",
            serde_json::json!({
                "current": 0,
                "total": 0,
                "message": ""
            }),
        )
        .ok();

    // Only create source record AFTER embeddings succeed
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    let source_id = format!("paste-{}", uuid::Uuid::now_v7());
    let source = vectordb::DocumentationSource {
        id: source_id.clone(),
        source_type: "paste".to_string(),
        name: title.clone(),
        url: None,
        file_path: Some(format!("pasted/{}", title)),
        chunk_count: chunks.len() as i64,
        created_at: now,
        updated_at: now,
        synced_to_cloud: false,
        org_id: None,
        status: "ready".to_string(),
        is_cloud_source: false,
        created_by: None,
        folder,
        excluded_paths: vec![],
    };

    {
        let db_guard = db.lock().unwrap();
        db_guard
            .create_source(&source)
            .map_err(|e| format!("Failed to create source record: {}", e))?;
    }

    app_handle
        .emit(
            "indexing-status",
            format!("Inserting {} chunk(s)...", chunks.len()),
        )
        .ok();

    for (i, (chunk, embedding)) in chunks.iter().zip(embeddings.into_iter()).enumerate() {
        {
            let db_guard = db.lock().unwrap();
            db_guard
                .insert_chunk(chunk, embedding, Some(&source_id))
                .map_err(|e| format!("Failed to insert chunk: {}", e))?;
        }

        eprintln!("[DEBUG] Inserted chunk {} of {}", i + 1, chunks.len());
    }

    // Flush database to ensure persistence
    app_handle.emit("indexing-status", "Saving to disk...").ok();
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .flush()
            .map_err(|e| format!("Failed to flush database: {}", e))?;
    }
    eprintln!("[DEBUG] Text snippet indexed and flushed successfully");

    let message = format!(
        "Successfully indexed text snippet: '{}' ({} chunk(s))",
        title,
        chunks.len()
    );
    app_handle.emit("indexing-status", &message).ok();
    emit_unit_event_all_windows(&app_handle, "sources-updated");
    eprintln!("[DEBUG] {}", message);

    // Clear indexing status
    app_handle.emit("indexing-status", "").ok();

    // Publish this source immediately so other devices can fetch/apply in realtime
    // without waiting for the periodic background sync cycle.
    // Non-fatal if not authenticated or user lacks write access.
    {
        let sync_handle = app_handle.clone();
        let sync_vault_id = target_vault_id.clone();
        let sync_source_id = source_id.clone();
        tauri::async_runtime::spawn(async move {
            let state = sync_handle.state::<AppState>();
            match crate::sync::push_source_to_cloud_internal(
                sync_handle.clone(),
                &state,
                sync_vault_id,
                sync_source_id,
            )
            .await
            {
                Ok(_) => {
                    emit_unit_event_all_windows(&sync_handle, "sources-updated");
                }
                Err(error) => {
                    tracing::debug!(error = %error, "Skipping immediate snippet publish after indexing");
                }
            }
        });
    }

    Ok(message)
}

#[tauri::command]
fn get_vector_db_stats(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let db_guard = state
        .vector_db
        .lock()
        .map_err(|_| "Failed to access vector DB".to_string())?;

    if let Some(ref db) = *db_guard {
        let stats = db
            .get_stats()
            .map_err(|e| format!("Failed to get stats: {}", e))?;

        Ok(serde_json::json!({
            "total_chunks": stats.total_chunks,
            "total_files": stats.total_files,
            "is_indexed": stats.total_chunks > 0,
        }))
    } else {
        Ok(serde_json::json!({
            "total_chunks": 0,
            "total_files": 0,
            "is_indexed": false,
        }))
    }
}

// ============================================================================
// Documentation Source Management Commands
// ============================================================================

#[tauri::command]
fn get_documentation_sources(
    state: State<'_, AppState>,
) -> Result<Vec<vectordb::DocumentationSourceWithStats>, String> {
    let db_guard = state
        .vector_db
        .lock()
        .map_err(|_| "Failed to access vector DB".to_string())?;

    if let Some(ref db) = *db_guard {
        // First try to get existing sources
        let sources = db
            .get_sources_with_stats()
            .map_err(|e| format!("Failed to get sources: {}", e))?;

        // If no sources exist, infer from existing chunks
        if sources.is_empty() {
            let inferred = db
                .infer_sources_from_chunks()
                .map_err(|e| format!("Failed to infer sources: {}", e))?;

            // Save inferred sources
            for source in &inferred {
                db.create_source(source).ok();
            }

            // Return the newly created sources
            db.get_sources_with_stats()
                .map_err(|e| format!("Failed to get sources after inference: {}", e))
        } else {
            Ok(sources)
        }
    } else {
        Ok(vec![])
    }
}

#[tauri::command]
fn get_source_name_by_url(
    state: State<'_, AppState>,
    url: String,
) -> Result<Option<String>, String> {
    let db_guard = state
        .vector_db
        .lock()
        .map_err(|_| "Failed to access vector DB".to_string())?;

    if let Some(ref db) = *db_guard {
        db.get_source_by_url(&url)
            .map(|opt| opt.map(|s| s.name))
            .map_err(|e| format!("Failed to get source: {}", e))
    } else {
        Ok(None)
    }
}

#[tauri::command]
fn get_source_chunks(
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
) -> Result<Vec<docs::DocumentChunk>, String> {
    let manager_guard = state
        .vault_manager
        .lock()
        .map_err(|_| "Failed to access vault manager".to_string())?;

    if let Some(ref manager) = *manager_guard {
        let db = manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;
        let db_guard = db.lock().unwrap();
        db_guard
            .get_chunks_by_source(&source_id)
            .map_err(|e| format!("Failed to get chunks: {}", e))
    } else {
        Ok(vec![])
    }
}

/// Get file tree summary for a source (lightweight - just paths and counts)
#[tauri::command]
fn get_source_file_tree(
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
) -> Result<Vec<(String, i64)>, String> {
    let manager_guard = state
        .vault_manager
        .lock()
        .map_err(|_| "Failed to access vault manager".to_string())?;

    if let Some(ref manager) = *manager_guard {
        let db = manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;
        let db_guard = db.lock().unwrap();
        db_guard
            .get_source_file_tree(&source_id)
            .map_err(|e| format!("Failed to get file tree: {}", e))
    } else {
        Ok(vec![])
    }
}

/// Get chunks for a specific file within a source
#[tauri::command]
fn get_chunks_for_file(
    state: State<'_, AppState>,
    source_id: String,
    file_path: String,
    vault_id: String,
) -> Result<Vec<docs::DocumentChunk>, String> {
    let manager_guard = state
        .vault_manager
        .lock()
        .map_err(|_| "Failed to access vault manager".to_string())?;

    if let Some(ref manager) = *manager_guard {
        let db = manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault database: {}", e))?;
        let db_guard = db.lock().unwrap();
        db_guard
            .get_chunks_for_file(&source_id, &file_path)
            .map_err(|e| format!("Failed to get file chunks: {}", e))
    } else {
        Ok(vec![])
    }
}

/// Delete all chunks under a directory path for a source
#[tauri::command]
async fn delete_chunks_by_directory(
    state: State<'_, AppState>,
    source_id: String,
    directory_path: String,
) -> Result<usize, String> {
    // Clone what we need before the async block
    let db = {
        let db_guard = state
            .vector_db
            .lock()
            .map_err(|_| "Failed to access vector DB".to_string())?;
        match &*db_guard {
            Some(db) => db.clone(),
            None => return Ok(0),
        }
    };

    // Run the delete operation on a blocking thread to avoid freezing the UI
    tokio::task::spawn_blocking(move || {
        db.delete_chunks_by_directory(&source_id, &directory_path)
            .map_err(|e| format!("Failed to delete chunks: {}", e))
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn delete_documentation_source(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    vault_id: Option<String>,
) -> Result<vectordb::DeleteSourceResult, String> {
    // Try vault-based deletion first if vault_id is provided
    if let Some(vid) = vault_id.clone() {
        let (db, source_synced, is_cloud_source) = {
            let manager_guard = state
                .vault_manager
                .lock()
                .map_err(|_| "Failed to access vault manager".to_string())?;
            let manager = manager_guard
                .as_ref()
                .ok_or_else(|| "Vault manager not initialized".to_string())?;
            let db = manager.get_vault_db(&vid).map_err(|e| e.to_string())?;

            // Check if source is synced to cloud
            let (synced, is_cloud) = {
                let db_guard = db.lock().unwrap();
                match db_guard.get_source(&source_id) {
                    Ok(Some(source)) => (source.synced_to_cloud, source.is_cloud_source),
                    _ => (false, false),
                }
            };
            (db, synced, is_cloud)
        };

        // Delete from cloud if:
        // 1. Source is synced to cloud (we created it locally and pushed)
        // 2. Source is a cloud source (came from cloud, user has write access to delete)
        // The server will check permissions - if user doesn't have write access, it returns an error
        if source_synced || is_cloud_source {
            if let Ok(access_token) =
                sync::CloudSyncClient::get_valid_access_token(&app_handle).await
            {
                let client = sync::CloudSyncClient::new(sync::SyncConfig::default());

                // Try to delete from cloud, but don't fail if it errors (e.g., no permission)
                match client
                    .delete_vault_source(&access_token, &vid, &source_id)
                    .await
                {
                    Ok(_) => {
                        eprintln!("[DEBUG] Deleted source {} from cloud", source_id);
                    }
                    Err(e) => {
                        // Log but don't fail - user might not have write access or source may not exist in cloud
                        eprintln!("[WARN] Failed to delete source from cloud: {}", e);
                    }
                }
            }
        }

        let source_id_clone = source_id.clone();
        let result = tokio::task::spawn_blocking(move || {
            let db_guard = db.lock().unwrap();
            db_guard
                .delete_source(&source_id_clone)
                .map_err(|e| format!("Failed to delete source: {}", e))
        })
        .await
        .map_err(|e| format!("Task failed: {}", e))?;

        // Emit event to update UI
        emit_unit_event_all_windows(&app_handle, "sources-updated");

        let mutation = realtime::SyncMessage::Source(realtime::SourceMutation {
            action: realtime::MutationAction::Delete,
            vault_id: vid.clone(),
            source_id: source_id.clone(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        let handle_clone = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = realtime::send_mutation(&handle_clone, mutation).await;
        });

        return result;
    }

    Err("vault_id is required".to_string())
}

/// Result of checking if a source needs refresh
#[derive(serde::Serialize)]
struct RefreshCheckResult {
    needs_refresh: bool,
    files_changed: usize,
    files_deleted: usize,
    files_added: usize,
}

#[tauri::command]
async fn check_source_needs_refresh(
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
) -> Result<RefreshCheckResult, String> {
    // Get the source details from the vault database
    let source = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;

        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source(&source_id)
                .map_err(|e| format!("Failed to get source: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    let source = source.ok_or("Source not found")?;

    match source.source_type.as_str() {
        "folder" => {
            if let Some(path) = source.file_path {
                check_folder_needs_refresh(state, source_id, vault_id, path).await
            } else {
                Ok(RefreshCheckResult {
                    needs_refresh: false,
                    files_changed: 0,
                    files_deleted: 0,
                    files_added: 0,
                })
            }
        }
        "url" => {
            // For URLs, we can't easily check without crawling
            // Return a result that indicates we don't know
            // The user can manually trigger refresh for URLs
            Ok(RefreshCheckResult {
                needs_refresh: false, // Can't determine without crawling
                files_changed: 0,
                files_deleted: 0,
                files_added: 0,
            })
        }
        _ => Ok(RefreshCheckResult {
            needs_refresh: false,
            files_changed: 0,
            files_deleted: 0,
            files_added: 0,
        }),
    }
}

/// Check if a folder source needs refresh without actually doing the refresh
async fn check_folder_needs_refresh(
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
    folder_path: String,
) -> Result<RefreshCheckResult, String> {
    let path = std::path::PathBuf::from(&folder_path);
    if !path.exists() {
        // Folder doesn't exist - all files are "deleted"
        let existing_count = {
            let manager_guard = state
                .vault_manager
                .lock()
                .map_err(|_| "Failed to access vault manager".to_string())?;
            if let Some(ref manager) = *manager_guard {
                let db = manager
                    .get_vault_db(&vault_id)
                    .map_err(|e| format!("Failed to get vault database: {}", e))?;
                let db_guard = db.lock().unwrap();
                db_guard
                    .get_source_file_info(&source_id)
                    .map_err(|e| format!("Failed to get file info: {}", e))?
                    .len()
            } else {
                0
            }
        };

        return Ok(RefreshCheckResult {
            needs_refresh: existing_count > 0,
            files_changed: 0,
            files_deleted: existing_count,
            files_added: 0,
        });
    }

    // Get existing file info from database
    let existing_files_raw = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source_file_info(&source_id)
                .map_err(|e| format!("Failed to get file info: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Normalize existing paths to canonical form for consistent comparison
    let existing_files: std::collections::HashMap<String, (Option<String>, Option<i64>, i64)> =
        existing_files_raw
            .into_iter()
            .map(|(path, info)| {
                let candidate = if std::path::Path::new(&path).is_absolute() {
                    std::path::PathBuf::from(&path)
                } else {
                    std::path::PathBuf::from(&folder_path).join(&path)
                };
                let canonical = std::fs::canonicalize(&candidate)
                    .unwrap_or(candidate)
                    .to_string_lossy()
                    .to_string();
                (canonical, info)
            })
            .collect();

    // Scan current files (already returns canonical paths)
    let current_files = docs::scan_docs_directory_with_info(&path)
        .map_err(|e| format!("Failed to scan directory: {}", e))?;

    // Determine what has changed
    let current_paths: std::collections::HashSet<String> =
        current_files.iter().map(|f| f.path.clone()).collect();
    let existing_paths: std::collections::HashSet<String> =
        existing_files.keys().cloned().collect();

    // Files deleted (exist in DB but not on disk)
    let files_deleted = existing_paths.difference(&current_paths).count();

    // Files added (exist on disk but not in DB)
    let mut files_added = 0;
    let mut files_changed = 0;

    let mut new_file_paths: Vec<String> = Vec::new();

    for file in &current_files {
        if let Some((existing_hash, existing_modified, _)) = existing_files.get(&file.path) {
            // Check if hash changed (if we have one to compare)
            let hash_changed = match existing_hash {
                Some(h) => h != &file.content_hash,
                None => false,
            };

            // Check if modification time is newer (only if we have a stored time to compare)
            let time_changed = match existing_modified {
                Some(m) => *m < file.modified,
                None => false, // No stored time = can't compare, assume unchanged
            };

            // File is changed if hash differs OR modification time is newer
            if hash_changed || time_changed {
                files_changed += 1;
            }
        } else {
            // File not in DB - check if it actually produces chunks before counting as "new"
            // This avoids showing refresh for empty/template files that never produce content
            let file_path = std::path::Path::new(&file.path);
            if let Ok(chunks) = docs::parse_single_file(file_path) {
                if !chunks.is_empty() {
                    files_added += 1;
                    new_file_paths.push(file.path.clone());
                }
                // If chunks is empty, skip this file - nothing to index
            }
        }
    }

    // Log details about detected changes
    if !new_file_paths.is_empty() {
        eprintln!(
            "[REFRESH CHECK] Files detected as NEW ({} total):",
            new_file_paths.len()
        );
        for path in &new_file_paths {
            eprintln!("[REFRESH CHECK]   - {}", path);
        }
        // Also log a sample of existing paths for comparison
        let sample_existing: Vec<_> = existing_paths.iter().take(3).collect();
        eprintln!(
            "[REFRESH CHECK] Sample existing DB paths: {:?}",
            sample_existing
        );
    }

    let needs_refresh = files_deleted > 0 || files_added > 0 || files_changed > 0;

    Ok(RefreshCheckResult {
        needs_refresh,
        files_changed,
        files_deleted,
        files_added,
    })
}

/// Backfill content hashes and modification times for a folder source
/// This allows change detection without re-embedding
#[tauri::command]
#[allow(dead_code)]
async fn backfill_source_metadata(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
) -> Result<String, String> {
    // Get the source details
    let source = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;

        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source(&source_id)
                .map_err(|e| format!("Failed to get source: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    let source = source.ok_or("Source not found")?;

    if source.source_type != "folder" {
        return Err("Backfill only works for folder sources".to_string());
    }

    let folder_path = source.file_path.ok_or("Source has no file path")?;
    let path = std::path::PathBuf::from(&folder_path);

    if !path.exists() {
        return Err("Source folder no longer exists".to_string());
    }

    app_handle
        .emit("indexing-status", "Scanning files for metadata backfill...")
        .ok();

    // Scan current files to get hashes and modification times
    let current_files = docs::scan_docs_directory_with_info(&path)
        .map_err(|e| format!("Failed to scan directory: {}", e))?;

    // Get the database
    let db = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Get existing file info to see what needs updating
    let existing_files = {
        let db_guard = db.lock().unwrap();
        db_guard
            .get_source_file_info(&source_id)
            .map_err(|e| format!("Failed to get file info: {}", e))?
    };

    let mut updated_count = 0;
    let total = current_files.len();

    for (i, file) in current_files.iter().enumerate() {
        // Check if this file exists in the DB (by path)
        if existing_files.contains_key(&file.path) {
            // Update the metadata
            let db_guard = db.lock().unwrap();
            db_guard
                .update_file_metadata(&source_id, &file.path, &file.content_hash, file.modified)
                .map_err(|e| format!("Failed to update metadata: {}", e))?;
            updated_count += 1;
        }

        // Progress update every 100 files
        if (i + 1) % 100 == 0 || i + 1 == total {
            app_handle
                .emit(
                    "indexing-status",
                    format!("Backfilling metadata: {}/{}", i + 1, total),
                )
                .ok();
        }
    }

    app_handle.emit("indexing-status", "").ok();

    Ok(format!("Updated metadata for {} files", updated_count))
}

#[tauri::command]
async fn refresh_documentation_source(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
) -> Result<String, String> {
    // Get the source details from the vault database
    let source = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;

        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source(&source_id)
                .map_err(|e| format!("Failed to get source: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    let source = source.ok_or("Source not found")?;

    // Clone values for use in refresh
    let vault_id_for_reindex = vault_id.clone();
    let source_id_clone = source_id.clone();

    // Re-index based on source type
    match source.source_type.as_str() {
        "url" => {
            if let Some(url) = source.url {
                // Use incremental URL refresh
                refresh_url_source_incremental(
                    app_handle,
                    state,
                    source_id_clone,
                    vault_id_for_reindex,
                    url,
                    source.folder,
                )
                .await
            } else {
                Err("Source URL not found".to_string())
            }
        }
        "folder" => {
            if let Some(path) = source.file_path {
                // Use incremental folder refresh
                refresh_folder_source_incremental(
                    app_handle,
                    state,
                    source_id_clone,
                    vault_id_for_reindex,
                    path,
                    source.url,
                )
                .await
            } else {
                Err("Source path not found".to_string())
            }
        }
        "paste" => {
            Err("Pasted content cannot be refreshed. Please paste the content again.".to_string())
        }
        _ => Err(format!("Unknown source type: {}", source.source_type)),
    }
}

/// Incremental refresh for folder sources - only re-indexes changed/new files
async fn refresh_folder_source_incremental(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
    folder_path: String,
    docs_base_url: Option<String>,
) -> Result<String, String> {
    let path = std::path::PathBuf::from(&folder_path);
    if !path.exists() {
        return Err(format!("Path does not exist: {}", folder_path));
    }

    let effective_docs_base_url = {
        let state_base = state.docs_base_url.lock().ok().and_then(|url| url.clone());
        state_base.or(docs_base_url)
    };

    app_handle
        .emit("indexing-status", "Scanning for changes...")
        .ok();

    // Get existing file info from database
    let existing_files_raw = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source_file_info(&source_id)
                .map_err(|e| format!("Failed to get file info: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Normalize existing paths to canonical form for consistent comparison
    let existing_files: std::collections::HashMap<String, (Option<String>, Option<i64>, i64)> =
        existing_files_raw
            .into_iter()
            .map(|(path, info)| {
                let candidate = if std::path::Path::new(&path).is_absolute() {
                    std::path::PathBuf::from(&path)
                } else {
                    std::path::PathBuf::from(&folder_path).join(&path)
                };
                let canonical = std::fs::canonicalize(&candidate)
                    .unwrap_or(candidate)
                    .to_string_lossy()
                    .to_string();
                (canonical, info)
            })
            .collect();

    // Scan current files (already returns canonical paths)
    let current_files = docs::scan_docs_directory_with_info(&path)
        .map_err(|e| format!("Failed to scan directory: {}", e))?;

    // Determine what needs to be done
    let current_paths: std::collections::HashSet<String> =
        current_files.iter().map(|f| f.path.clone()).collect();
    let existing_paths: std::collections::HashSet<String> =
        existing_files.keys().cloned().collect();

    // Files to delete (exist in DB but not on disk)
    let deleted_files: Vec<&String> = existing_paths.difference(&current_paths).collect();

    // Files to add or update
    let mut files_to_process: Vec<&docs::FileInfo> = Vec::new();
    for file in &current_files {
        if let Some((existing_hash, existing_modified, _)) = existing_files.get(&file.path) {
            // Only count as changed if we have a hash to compare AND it differs
            let hash_changed = match existing_hash {
                Some(h) => h != &file.content_hash,
                None => false, // No hash stored = legacy data, assume unchanged
            };

            // Only use time comparison if we have a stored hash
            let time_changed = if existing_hash.is_some() {
                existing_modified
                    .map(|m| m < file.modified)
                    .unwrap_or(false)
            } else {
                false
            };

            if hash_changed || time_changed {
                files_to_process.push(file);
            }
        } else {
            // New file
            files_to_process.push(file);
        }
    }

    let total_changes = deleted_files.len() + files_to_process.len();
    if total_changes == 0 {
        app_handle.emit("indexing-status", "").ok();
        return Ok("No changes detected".to_string());
    }

    app_handle
        .emit(
            "indexing-status",
            format!(
                "Found {} files to update, {} to delete",
                files_to_process.len(),
                deleted_files.len()
            ),
        )
        .ok();

    // Get the database reference
    let db = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Delete chunks for removed files
    for file_path in &deleted_files {
        let db_guard = db.lock().unwrap();
        db_guard
            .delete_chunks_for_file(&source_id, file_path)
            .map_err(|e| format!("Failed to delete chunks for {}: {}", file_path, e))?;
    }

    // Process changed/new files
    if !files_to_process.is_empty() {
        let chunking_config = docs::ChunkingConfig::default();
        let mut all_chunks: Vec<(docs::DocumentChunk, String, i64)> = Vec::new();

        // Use the source folder as base path for relative paths (privacy for cloud sync)
        let base_path = std::path::Path::new(&folder_path);

        for file_info in &files_to_process {
            let file_path = std::path::Path::new(&file_info.path);

            // Delete old chunks for this file first
            {
                let db_guard = db.lock().unwrap();
                db_guard
                    .delete_chunks_for_file(&source_id, &file_info.path)
                    .ok();
            }

            // Parse the file with base path for relative paths
            match docs::parse_single_file_with_base(
                file_path,
                Some(base_path),
                effective_docs_base_url.as_deref(),
            ) {
                Ok(chunks) => {
                    if chunks.is_empty() {
                        eprintln!(
                            "[REFRESH] File parsed but produced 0 chunks: {}",
                            file_info.path
                        );
                    } else {
                        eprintln!(
                            "[REFRESH] File parsed, {} chunks (file_path in chunk: {})",
                            chunks.len(),
                            chunks
                                .first()
                                .map(|c| c.file_path.as_str())
                                .unwrap_or("N/A")
                        );
                    }
                    for chunk in chunks {
                        let sub_chunks = docs::chunk_large_content(&chunk, &chunking_config);
                        for sub_chunk in sub_chunks {
                            all_chunks.push((
                                sub_chunk,
                                file_info.content_hash.clone(),
                                file_info.modified,
                            ));
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[REFRESH] Failed to parse file {}: {}", file_info.path, e);
                }
            }
        }

        if !all_chunks.is_empty() {
            app_handle
                .emit(
                    "indexing-status",
                    format!("Generating embeddings for {} chunks...", all_chunks.len()),
                )
                .ok();

            // Generate embeddings
            let texts: Vec<String> = all_chunks
                .iter()
                .map(|(chunk, _, _)| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
                .collect();

            // Use progress-reporting version of embeddings generation
            let app_handle_clone = app_handle.clone();
            let progress_callback = Box::new(move |processed: usize, total: usize| {
                app_handle_clone
                    .emit(
                        "indexing-progress",
                        serde_json::json!({
                            "current": processed,
                            "total": total,
                            "message": format!("Generating embeddings: {}/{}", processed, total)
                        }),
                    )
                    .ok();
            });

            let embeddings =
                vectordb::generate_embeddings_batch_with_progress(&texts, progress_callback)
                    .await
                    .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

            // Clear progress after completion
            app_handle
                .emit(
                    "indexing-progress",
                    serde_json::json!({
                        "current": 0,
                        "total": 0,
                        "message": ""
                    }),
                )
                .ok();

            // Insert chunks with hashes
            app_handle.emit("indexing-status", "Updating index...").ok();
            for ((chunk, content_hash, file_modified), embedding) in
                all_chunks.into_iter().zip(embeddings.into_iter())
            {
                let db_guard = db.lock().unwrap();
                db_guard
                    .insert_chunk_with_hash(
                        &chunk,
                        embedding,
                        Some(&source_id),
                        &content_hash,
                        Some(file_modified),
                    )
                    .map_err(|e| format!("Failed to insert chunk: {}", e))?;
            }
        }
    }

    // Update source chunk count
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .sync_source_chunk_count(&source_id)
            .map_err(|e| format!("Failed to update chunk count: {}", e))?;
    }

    app_handle.emit("indexing-status", "").ok();

    let message = format!(
        "Refreshed: {} files updated, {} files removed",
        files_to_process.len(),
        deleted_files.len()
    );

    Ok(message)
}

/// Incremental refresh for URL sources - only re-indexes changed pages
async fn refresh_url_source_incremental(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    vault_id: String,
    url: String,
    _folder: Option<String>,
) -> Result<String, String> {
    app_handle
        .emit("indexing-status", "Checking for updates...")
        .ok();

    // Get existing URL info from database
    let existing_urls = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            let db = manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?;
            let db_guard = db.lock().unwrap();
            db_guard
                .get_source_url_info(&source_id)
                .map_err(|e| format!("Failed to get URL info: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Configure crawler
    let config = crawler::CrawlerConfig {
        max_pages: 100,
        max_depth: 10,
        same_domain_only: true,
        require_base_path: true,
        user_agent: "Ida Documentation Crawler/1.0".to_string(),
        request_delay_ms: 300,
        crawl_mode: crawler::CrawlMode::Auto,
        respect_robots_txt: true,
    };

    // Crawl the website
    app_handle
        .emit("indexing-status", "Crawling for updates...")
        .ok();
    let mut crawler_instance = crawler::WebCrawler::new(&url, config)
        .map_err(|e| format!("Failed to initialize crawler: {}", e))?;

    let crawled_chunks = crawler_instance
        .crawl()
        .await
        .map_err(|e| format!("Failed to crawl website: {}", e))?;

    if crawled_chunks.is_empty() {
        app_handle.emit("indexing-status", "").ok();
        return Ok("No content found on website".to_string());
    }

    // Group chunks by URL and compute hashes
    let mut url_to_chunks: std::collections::HashMap<String, Vec<docs::DocumentChunk>> =
        std::collections::HashMap::new();
    let mut url_to_hash: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();

    for chunk in crawled_chunks {
        if let Some(ref chunk_url) = chunk.url {
            url_to_chunks
                .entry(chunk_url.clone())
                .or_default()
                .push(chunk.clone());

            // Compute combined content hash for this URL
            if !url_to_hash.contains_key(chunk_url) {
                url_to_hash.insert(
                    chunk_url.clone(),
                    sync::compute_content_hash(&chunk.content),
                );
            } else {
                // Update hash to include all chunks from this URL
                let existing = url_to_hash.get(chunk_url).unwrap().clone();
                let combined = format!("{}{}", existing, chunk.content);
                url_to_hash.insert(chunk_url.clone(), sync::compute_content_hash(&combined));
            }
        }
    }

    let current_urls: std::collections::HashSet<String> = url_to_chunks.keys().cloned().collect();
    let existing_url_set: std::collections::HashSet<String> =
        existing_urls.keys().cloned().collect();

    // URLs to delete (exist in DB but not in current crawl)
    let deleted_urls: Vec<&String> = existing_url_set.difference(&current_urls).collect();

    // URLs to add or update
    let mut urls_to_process: Vec<&String> = Vec::new();
    for url in current_urls.iter() {
        let new_hash = url_to_hash.get(url);
        if let Some((existing_hash, _)) = existing_urls.get(url) {
            // Check if content has changed
            if existing_hash.as_ref() != new_hash {
                urls_to_process.push(url);
            }
        } else {
            // New URL
            urls_to_process.push(url);
        }
    }

    let total_changes = deleted_urls.len() + urls_to_process.len();
    if total_changes == 0 {
        app_handle.emit("indexing-status", "").ok();
        return Ok("No changes detected".to_string());
    }

    app_handle
        .emit(
            "indexing-status",
            format!(
                "Found {} pages to update, {} to remove",
                urls_to_process.len(),
                deleted_urls.len()
            ),
        )
        .ok();

    // Get the database reference
    let db = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;
        if let Some(ref manager) = *manager_guard {
            manager
                .get_vault_db(&vault_id)
                .map_err(|e| format!("Failed to get vault database: {}", e))?
        } else {
            return Err("Vault manager not initialized".to_string());
        }
    };

    // Delete chunks for removed URLs
    for url in &deleted_urls {
        let db_guard = db.lock().unwrap();
        db_guard
            .delete_chunks_for_url(&source_id, url)
            .map_err(|e| format!("Failed to delete chunks for {}: {}", url, e))?;
    }

    // Process changed/new URLs
    if !urls_to_process.is_empty() {
        let chunking_config = docs::ChunkingConfig::default();
        let mut all_chunks: Vec<(docs::DocumentChunk, String)> = Vec::new();

        for page_url in &urls_to_process {
            // Delete old chunks for this URL first
            {
                let db_guard = db.lock().unwrap();
                db_guard.delete_chunks_for_url(&source_id, page_url).ok();
            }

            // Get chunks for this URL and apply semantic chunking
            if let Some(chunks) = url_to_chunks.get(*page_url) {
                let content_hash = url_to_hash.get(*page_url).cloned().unwrap_or_default();
                for chunk in chunks {
                    let sub_chunks = docs::chunk_large_content(chunk, &chunking_config);
                    for sub_chunk in sub_chunks {
                        all_chunks.push((sub_chunk, content_hash.clone()));
                    }
                }
            }
        }

        if !all_chunks.is_empty() {
            app_handle
                .emit(
                    "indexing-status",
                    format!("Generating embeddings for {} chunks...", all_chunks.len()),
                )
                .ok();

            // Generate embeddings
            let texts: Vec<String> = all_chunks
                .iter()
                .map(|(chunk, _)| format!("{} {} {}", chunk.title, chunk.heading, chunk.content))
                .collect();

            // Use progress-reporting version of embeddings generation
            let app_handle_clone = app_handle.clone();
            let progress_callback = Box::new(move |processed: usize, total: usize| {
                app_handle_clone
                    .emit(
                        "indexing-progress",
                        serde_json::json!({
                            "current": processed,
                            "total": total,
                            "message": format!("Generating embeddings: {}/{}", processed, total)
                        }),
                    )
                    .ok();
            });

            let embeddings =
                vectordb::generate_embeddings_batch_with_progress(&texts, progress_callback)
                    .await
                    .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

            // Clear progress after completion
            app_handle
                .emit(
                    "indexing-progress",
                    serde_json::json!({
                        "current": 0,
                        "total": 0,
                        "message": ""
                    }),
                )
                .ok();

            // Insert chunks with hashes
            app_handle.emit("indexing-status", "Updating index...").ok();
            for ((chunk, content_hash), embedding) in
                all_chunks.into_iter().zip(embeddings.into_iter())
            {
                let db_guard = db.lock().unwrap();
                db_guard
                    .insert_chunk_with_hash(
                        &chunk,
                        embedding,
                        Some(&source_id),
                        &content_hash,
                        None, // URLs don't have file modified times
                    )
                    .map_err(|e| format!("Failed to insert chunk: {}", e))?;
            }
        }
    }

    // Update source chunk count
    {
        let db_guard = db.lock().unwrap();
        db_guard
            .sync_source_chunk_count(&source_id)
            .map_err(|e| format!("Failed to update chunk count: {}", e))?;
    }

    app_handle.emit("indexing-status", "").ok();

    let message = format!(
        "Refreshed: {} pages updated, {} pages removed",
        urls_to_process.len(),
        deleted_urls.len()
    );

    Ok(message)
}

#[tauri::command]
fn clear_all_documentation(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let db_guard = state
        .vector_db
        .lock()
        .map_err(|_| "Failed to access vector DB".to_string())?;

    if let Some(ref db) = *db_guard {
        // Get all sources and delete them
        let sources = db
            .get_sources()
            .map_err(|e| format!("Failed to get sources: {}", e))?;

        let mut total_deleted = 0;
        for source in &sources {
            if let Ok(result) = db.delete_source(&source.id) {
                total_deleted += result.chunks_deleted;
            }
        }

        // Also clear any orphaned chunks
        let chunk_ids = db
            .get_all_chunk_ids()
            .map_err(|e| format!("Failed to get chunk IDs: {}", e))?;

        for chunk_id in &chunk_ids {
            db.delete_chunk(chunk_id).ok();
            total_deleted += 1;
        }

        Ok(serde_json::json!({
            "sources_deleted": sources.len(),
            "chunks_deleted": total_deleted,
        }))
    } else {
        Err("Vector DB not initialized".to_string())
    }
}

#[tauri::command]
fn toggle_test_mode(state: State<'_, AppState>) -> Result<bool, String> {
    let current = state.test_mode.load(Ordering::Relaxed);
    let new_value = !current;
    state.test_mode.store(new_value, Ordering::Relaxed);

    eprintln!(
        "[TEST MODE] Test mode {}",
        if new_value { "enabled" } else { "disabled" }
    );
    Ok(new_value)
}

#[tauri::command]
async fn inject_test_transcription(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    text: String,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("Text cannot be empty".to_string());
    }

    eprintln!("[INJECT] Injecting transcription: {}", text);

    // Emit transcription event
    app_handle.emit("transcription", text.clone()).ok();

    // Update full transcript and clone it before the await point
    let (transcript_for_analysis, current_word_count) = {
        if let Ok(mut full_text) = state.full_transcript.lock() {
            if !full_text.is_empty() {
                full_text.push(' ');
            }
            full_text.push_str(&text);
            let word_count = full_text.split_whitespace().count();
            eprintln!(
                "[INJECT] Full transcript updated. Length: {} chars, Words: {}",
                full_text.len(),
                word_count
            );
            (full_text.clone(), word_count)
        } else {
            eprintln!("[ERROR] Failed to lock full_transcript");
            (String::new(), 0)
        }
    }; // MutexGuard is dropped here

    // Only generate recommendations if:
    // 1. We have at least 10 new words since last recommendation (same as audio capture)
    // 2. Transcript has at least 5 words total
    let last_word_count = state.last_recommendation_word_count.load(Ordering::Relaxed) as usize;
    let word_increase = current_word_count.saturating_sub(last_word_count);

    eprintln!(
        "[INJECT] Word count: current={}, last_rec={}, increase={}",
        current_word_count, last_word_count, word_increase
    );
    eprintln!(
        "[INJECT] Transcript chars available for analysis: {}",
        transcript_for_analysis.len()
    );

    if current_word_count >= 5 && word_increase >= 10 {
        if !try_acquire_recommendation_slot(&state.recommendation_in_flight) {
            eprintln!("[INJECT] Recommendation already running, skipping trigger");
            return Ok(());
        }

        eprintln!("[INJECT] ✓ Threshold met, spawning recommendation task");
        let app_handle_clone = app_handle.clone();
        let transcript_clone = clip_transcript_for_recommendations(&transcript_for_analysis);
        let last_recommendation_clone = Arc::clone(&state.last_recommendation);
        let last_recommendation_word_count_clone =
            Arc::clone(&state.last_recommendation_word_count);
        let last_recommendation_time_clone = Arc::clone(&state.last_recommendation_time);
        let recommendation_history_clone = Arc::clone(&state.recommendation_history);
        let recommendation_signature_history_clone =
            Arc::clone(&state.recommendation_signature_history);
        let vault_manager_clone = Arc::clone(&state.vault_manager);
        let session_db_clone = Arc::clone(&state.session_db);
        let current_session_id_clone = Arc::clone(&state.current_session_id);
        let instant_recs_enabled = state.instant_recs_enabled.load(Ordering::Relaxed);
        let recommendation_in_flight_clone = Arc::clone(&state.recommendation_in_flight);

        // Spawn async task for recommendations (same logic as audio capture)
        tokio::spawn(async move {
            let _in_flight_guard = RecommendationInFlightGuard::new(recommendation_in_flight_clone);
            eprintln!(
                "[INJECT-REC] Starting recommendation generation for {} chars, {} words",
                transcript_clone.len(),
                current_word_count
            );

            match recommendations::generate_sales_recommendations(
                &transcript_clone,
                &vault_manager_clone,
                instant_recs_enabled,
                None,
            )
            .await
            {
                Ok(Some(rec_response)) => {
                    if let Some(reason) =
                        recommendations::recommendation_suppression_reason(&rec_response)
                    {
                        eprintln!("[INJECT] Skipping recommendation: {}", reason);
                        return;
                    }

                    let rec_signature = build_recommendation_signature(&rec_response);

                    // Check if recommendation is similar to last one (same logic as audio capture)
                    let is_duplicate = if let Ok(last_rec) = last_recommendation_clone.lock() {
                        let sim = similarity(&rec_response.text, &last_rec);
                        eprintln!("[INJECT] Similarity to last recommendation: {:.2}", sim);
                        sim > 0.5
                    } else {
                        false
                    };

                    // Also check against recent history
                    let is_similar_to_recent =
                        if let Ok(history) = recommendation_history_clone.lock() {
                            history
                                .iter()
                                .rev()
                                .take(3)
                                .any(|h| similarity(&rec_response.text, h) > 0.5)
                        } else {
                            false
                        };

                    let is_same_signature = if rec_signature.is_empty() {
                        false
                    } else if let Ok(sig_history) = recommendation_signature_history_clone.lock() {
                        sig_history
                            .iter()
                            .rev()
                            .take(3)
                            .any(|h| h == &rec_signature)
                    } else {
                        false
                    };

                    if is_duplicate || is_similar_to_recent || is_same_signature {
                        eprintln!("[INJECT] Skipping duplicate/similar recommendation");
                    } else {
                        eprintln!(
                            "[INJECT] Generated recommendation: {} chars",
                            rec_response.text.len()
                        );
                        eprintln!("[INJECT] Recommendation text: {}", rec_response.text);
                        eprintln!("[INJECT] Sources: {} docs", rec_response.sources.len());

                        // Update last recommendation
                        if let Ok(mut last_rec) = last_recommendation_clone.lock() {
                            *last_rec = rec_response.text.clone();
                        }
                        if let Ok(mut last_time) = last_recommendation_time_clone.lock() {
                            *last_time = std::time::Instant::now();
                        }
                        last_recommendation_word_count_clone
                            .store(current_word_count as u32, Ordering::Relaxed);

                        if let Err(e) = app_handle_clone.emit("recommendation", &rec_response) {
                            eprintln!("[ERROR] Failed to emit recommendation: {}", e);
                        } else {
                            eprintln!("[INJECT] Successfully emitted recommendation event");
                            // Add to recommendation history
                            if let Ok(mut history) = recommendation_history_clone.lock() {
                                history.push(rec_response.text.clone());
                            }
                            if !rec_signature.is_empty() {
                                if let Ok(mut sig_history) =
                                    recommendation_signature_history_clone.lock()
                                {
                                    sig_history.push(rec_signature);
                                    if sig_history.len() > 25 {
                                        let excess = sig_history.len() - 25;
                                        sig_history.drain(0..excess);
                                    }
                                }
                            }

                            // Save recommendation to database if we have an active session
                            if let Ok(session_id_guard) = current_session_id_clone.lock() {
                                if let Some(ref session_id) = *session_id_guard {
                                    if let Ok(db_guard) = session_db_clone.lock() {
                                        if let Some(ref db) = *db_guard {
                                            let sources_json =
                                                serde_json::to_string(&rec_response.sources)
                                                    .unwrap_or_else(|_| "[]".to_string());
                                            if let Err(e) = db.save_recommendation(
                                                session_id,
                                                rec_response.text.clone(),
                                                sources_json,
                                            ) {
                                                eprintln!("[ERROR] Failed to save recommendation to DB: {}", e);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    eprintln!("[ERROR] Failed to generate recommendation: {}", e);
                }
            }
        });
    } else {
        eprintln!(
            "[INJECT] ✗ Threshold NOT met: needs {} more words (current={}, last={}, increase={})",
            10_usize.saturating_sub(word_increase),
            current_word_count,
            last_word_count,
            word_increase
        );
    }

    Ok(())
}

/// Process a streaming transcript update for recommendations (used by AssemblyAI)
/// This allows the frontend to trigger recommendation generation when utterances or
/// end_of_turn events are received from AssemblyAI streaming.
#[tauri::command]
async fn process_transcript_for_recommendations(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    text: String,
    is_utterance: bool,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(()); // Silently skip empty text
    }

    let source = if is_utterance {
        "UTTERANCE"
    } else {
        "END_OF_TURN"
    };
    eprintln!(
        "[STREAM-REC] Processing {} transcript: '{}'",
        source,
        text.chars().take(50).collect::<String>()
    );

    // Update full transcript
    let (transcript_for_analysis, current_word_count) = {
        if let Ok(mut full_text) = state.full_transcript.lock() {
            if !full_text.is_empty() {
                full_text.push(' ');
            }
            full_text.push_str(&text);
            let word_count = full_text.split_whitespace().count();
            eprintln!(
                "[STREAM-REC] Full transcript updated. Words: {}",
                word_count
            );
            (full_text.clone(), word_count)
        } else {
            eprintln!("[ERROR] Failed to lock full_transcript");
            return Err("Failed to lock transcript".to_string());
        }
    };

    // Check thresholds - use lower threshold for utterances (faster response)
    let last_word_count = state.last_recommendation_word_count.load(Ordering::Relaxed) as usize;
    let word_increase = current_word_count.saturating_sub(last_word_count);

    let time_since_last_rec = state
        .last_recommendation_time
        .lock()
        .map(|instant| instant.elapsed().as_secs())
        .unwrap_or(999);

    // Lower thresholds for utterance-based recommendations (faster but still reasonable)
    let min_word_increase: usize = if is_utterance { 8 } else { 12 };
    let min_time_gap: u64 = if is_utterance { 2 } else { 3 };

    eprintln!("[STREAM-REC] Word count: current={}, last_rec={}, increase={}, time_since_last={}s, thresholds=({}, {}s)",
        current_word_count, last_word_count, word_increase, time_since_last_rec, min_word_increase, min_time_gap);

    if current_word_count >= 5
        && word_increase >= min_word_increase
        && time_since_last_rec >= min_time_gap
    {
        if !try_acquire_recommendation_slot(&state.recommendation_in_flight) {
            eprintln!("[STREAM-REC] Recommendation already running, skipping trigger");
            return Ok(());
        }

        eprintln!("[STREAM-REC] ✓ Threshold met, generating recommendation");

        let app_handle_clone = app_handle.clone();
        let transcript_clone = clip_transcript_for_recommendations(&transcript_for_analysis);
        let last_recommendation_clone = Arc::clone(&state.last_recommendation);
        let last_recommendation_word_count_clone =
            Arc::clone(&state.last_recommendation_word_count);
        let last_recommendation_time_clone = Arc::clone(&state.last_recommendation_time);
        let recommendation_history_clone = Arc::clone(&state.recommendation_history);
        let recommendation_signature_history_clone =
            Arc::clone(&state.recommendation_signature_history);
        let vault_manager_clone = Arc::clone(&state.vault_manager);
        let session_db_clone = Arc::clone(&state.session_db);
        let current_session_id_clone = Arc::clone(&state.current_session_id);
        let instant_recs_enabled = state.instant_recs_enabled.load(Ordering::Relaxed);
        let recommendation_in_flight_clone = Arc::clone(&state.recommendation_in_flight);

        // Spawn async task for recommendations
        tokio::spawn(async move {
            let _in_flight_guard = RecommendationInFlightGuard::new(recommendation_in_flight_clone);
            eprintln!(
                "[STREAM-REC] Starting recommendation generation for {} words",
                current_word_count
            );

            match recommendations::generate_sales_recommendations(
                &transcript_clone,
                &vault_manager_clone,
                instant_recs_enabled,
                None,
            )
            .await
            {
                Ok(Some(rec_response)) => {
                    if let Some(reason) =
                        recommendations::recommendation_suppression_reason(&rec_response)
                    {
                        eprintln!("[STREAM-REC] Skipping recommendation: {}", reason);
                        return;
                    }

                    let rec_signature = build_recommendation_signature(&rec_response);

                    // Check for duplicates
                    let is_duplicate = if let Ok(last_rec) = last_recommendation_clone.lock() {
                        let sim = similarity(&rec_response.text, &last_rec);
                        sim > 0.5
                    } else {
                        false
                    };

                    let is_similar_to_recent =
                        if let Ok(history) = recommendation_history_clone.lock() {
                            history
                                .iter()
                                .rev()
                                .take(3)
                                .any(|h| similarity(&rec_response.text, h) > 0.5)
                        } else {
                            false
                        };

                    let is_same_signature = if rec_signature.is_empty() {
                        false
                    } else if let Ok(sig_history) = recommendation_signature_history_clone.lock() {
                        sig_history
                            .iter()
                            .rev()
                            .take(3)
                            .any(|h| h == &rec_signature)
                    } else {
                        false
                    };

                    if is_duplicate || is_similar_to_recent || is_same_signature {
                        eprintln!("[STREAM-REC] Skipping duplicate/similar recommendation");
                        return;
                    }

                    eprintln!(
                        "[STREAM-REC] ✅ Generated recommendation: {} chars, {} sources",
                        rec_response.text.len(),
                        rec_response.sources.len()
                    );

                    // Update tracking state
                    if let Ok(mut last_rec) = last_recommendation_clone.lock() {
                        *last_rec = rec_response.text.clone();
                    }
                    if let Ok(mut last_time) = last_recommendation_time_clone.lock() {
                        *last_time = std::time::Instant::now();
                    }
                    last_recommendation_word_count_clone
                        .store(current_word_count as u32, Ordering::Relaxed);

                    // Emit recommendation event
                    if let Err(e) = app_handle_clone.emit("recommendation", &rec_response) {
                        eprintln!("[ERROR] Failed to emit recommendation: {}", e);
                    } else {
                        // Track analytics
                        let _ = telemetry::TelemetryTracker::track_recommendation_generated(
                            &app_handle_clone,
                        )
                        .await;

                        // Add to history
                        if let Ok(mut history) = recommendation_history_clone.lock() {
                            history.push(rec_response.text.clone());
                        }
                        if !rec_signature.is_empty() {
                            if let Ok(mut sig_history) =
                                recommendation_signature_history_clone.lock()
                            {
                                sig_history.push(rec_signature);
                                if sig_history.len() > 25 {
                                    let excess = sig_history.len() - 25;
                                    sig_history.drain(0..excess);
                                }
                            }
                        }

                        // Save to database
                        if let Ok(session_id_guard) = current_session_id_clone.lock() {
                            if let Some(ref session_id) = *session_id_guard {
                                if let Ok(db_guard) = session_db_clone.lock() {
                                    if let Some(ref db) = *db_guard {
                                        let sources_json =
                                            serde_json::to_string(&rec_response.sources)
                                                .unwrap_or_else(|_| "[]".to_string());
                                        if let Err(e) = db.save_recommendation(
                                            session_id,
                                            rec_response.text.clone(),
                                            sources_json,
                                        ) {
                                            eprintln!(
                                                "[ERROR] Failed to save recommendation: {}",
                                                e
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    eprintln!("[ERROR] Failed to generate recommendation: {}", e);
                }
            }
        });
    } else {
        eprintln!(
            "[STREAM-REC] ✗ Threshold NOT met (need {} more words or {}s cooldown)",
            min_word_increase.saturating_sub(word_increase),
            min_time_gap.saturating_sub(time_since_last_rec)
        );
    }

    Ok(())
}

#[tauri::command]
fn get_system_prompt(state: State<'_, AppState>) -> Result<String, String> {
    // Return only the user-editable addendum, not the core prompt
    state
        .user_prompt_addendum
        .lock()
        .map(|prompt| prompt.clone())
        .map_err(|_| "Failed to access system prompt".to_string())
}

#[tauri::command]
fn set_system_prompt(prompt: String, state: State<'_, AppState>) -> Result<(), String> {
    // Only update the user-editable addendum
    state
        .user_prompt_addendum
        .lock()
        .map(|mut p| *p = prompt)
        .map_err(|_| "Failed to update system prompt".to_string())
}

#[tauri::command]
fn get_default_system_prompt() -> String {
    chat::DEFAULT_USER_PROMPT_ADDENDUM.to_string()
}

#[tauri::command]
fn get_docs_base_url(state: State<'_, AppState>) -> Result<Option<String>, String> {
    state
        .docs_base_url
        .lock()
        .map(|url| url.clone())
        .map_err(|_| "Failed to access docs base URL".to_string())
}

#[tauri::command]
fn set_docs_base_url(base_url: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    let normalized = base_url
        .map(|b| b.trim().trim_end_matches('/').to_string())
        .filter(|b| !b.is_empty());

    state
        .docs_base_url
        .lock()
        .map(|mut url| *url = normalized)
        .map_err(|_| "Failed to update docs base URL".to_string())
}

#[tauri::command]
fn get_instant_recommendations_enabled(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.instant_recs_enabled.load(Ordering::Relaxed))
}

#[tauri::command]
fn set_instant_recommendations_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.instant_recs_enabled.store(enabled, Ordering::Relaxed);
    Ok(())
}

// ==================== Chat Model Commands ====================

#[tauri::command]
async fn get_chat_model() -> Result<chat::ChatModel, String> {
    Ok(chat::get_chat_model().await)
}

#[tauri::command]
async fn set_chat_model(model: chat::ChatModel) -> Result<(), String> {
    chat::set_chat_model(model).await;
    Ok(())
}

// ==================== Session Management Commands ====================

#[tauri::command]
async fn create_session(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    title: Option<String>,
    metadata: Option<String>,
    account_id: Option<String>,
    calendar_event_id: Option<String>,
    calendar_event_summary: Option<String>,
    calendar_event_start: Option<String>,
    calendar_event_end: Option<String>,
) -> Result<String, String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let owner_email = get_active_profile_email(&app_handle);

    // If a calendar_event_id is provided, use create_or_get to do upsert and
    // avoid duplicates (mirrors the browser-path behaviour).
    let (session_id, session) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let cal_event_id = calendar_event_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());

        let id = if let Some(event_id) = cal_event_id {
            let (sid, _) = db
                .create_or_get_session_for_calendar_event(
                    event_id,
                    title.clone(),
                    metadata.clone(),
                    owner_email.as_deref(),
                    &active_vault_id,
                    calendar_event_summary.as_deref(),
                    calendar_event_start.as_deref(),
                    calendar_event_end.as_deref(),
                    Some("confirmed"),
                    None,
                )
                .map_err(|e| format!("Failed to create/get session for calendar event: {}", e))?;
            sid
        } else {
            let (sid, _) = db
                .create_session_with_cloud_id(
                    title,
                    metadata,
                    owner_email.as_deref(),
                    &active_vault_id,
                )
                .map_err(|e| format!("Failed to create session: {}", e))?;
            sid
        };

        if let Err(e) = db.set_session_vault_id(&id, Some(&active_vault_id)) {
            if cal_event_id.is_none() {
                let _ = db.delete_session(&id);
            }
            return Err(format!("Failed to scope session to workspace: {}", e));
        }

        // Link to account if provided.
        if let Some(acct_id) = account_id {
            db.link_session_to_account(&id, &acct_id)
                .map_err(|e| format!("Failed to link session to account: {}", e))?;
        }

        let session = db
            .get_session(&id)
            .map_err(|e| format!("Failed to get session: {}", e))?;

        (id, session)
    };

    // Store current session ID
    if let Ok(mut current) = state.current_session_id.lock() {
        *current = Some(session_id.clone());
    }

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Create,
        id: session.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session.account_id,
            owner_email: session.owner_email,
            title: session.title,
            slug: session.slug,
            created_at: session.created_at,
            ended_at: session.ended_at,
            total_duration: session.total_duration,
            metadata: session.metadata,
            calendar_event_id: session.calendar_event_id.clone(),
            calendar_event_status: session.calendar_event_status.clone(),
            calendar_event_summary: session.calendar_event_summary.clone(),
            calendar_event_start: session.calendar_event_start.clone(),
            calendar_event_end: session.calendar_event_end.clone(),
            meeting_class: session.meeting_class.clone(),
            vault_id: session
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });

    // Preserve parent-before-child ordering for callers that immediately save
    // a session note after creating the session. The send may still queue while
    // offline, but it is durably ordered before this command returns.
    if let Err(error) = realtime::send_mutation(&app_handle, mutation).await {
        tracing::warn!(%error, %session_id, "Failed to enqueue created session mutation");
    }

    debug!(%session_id, "Created session");
    Ok(session_id)
}

#[tauri::command]
async fn find_session_by_calendar_event(
    state: State<'_, AppState>,
    event_id: String,
) -> Result<Option<serde_json::Value>, String> {
    let event_id = event_id.trim().to_string();
    if event_id.is_empty() {
        return Ok(None);
    }

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let owner_email = None::<&str>; // owner scoping handled by caller
    match db.get_session_id_for_calendar_event(&event_id, owner_email) {
        Ok(Some(local_id)) => {
            let session = db
                .get_session(&local_id)
                .map_err(|e| format!("Failed to get session: {}", e))?;
            Ok(Some(serde_json::json!({
                "id": local_id,
                "account_id": session.account_id,
            })))
        }
        Ok(None) => Ok(None),
        Err(e) => Err(format!("Failed to find session by calendar event: {}", e)),
    }
}

#[tauri::command]
async fn end_session(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        db.end_session(&session_id)
            .map_err(|e| format!("Failed to end session: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Clear current session ID
    if let Ok(mut current) = state.current_session_id.lock() {
        if current.as_deref() == Some(session_id.as_str()) {
            *current = None;
        }
    }

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    debug!(session_id, "Ended session");
    Ok(())
}

#[tauri::command]
async fn add_session_duration(
    state: State<'_, AppState>,
    session_id: String,
    duration_secs: i64,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let session = db
        .get_session(&session_id)
        .map_err(|e| format!("Failed to get session: {}", e))?;
    let vault_id = session
        .vault_id
        .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("Session is not in the active workspace".to_string());
    }

    db.add_session_duration(&session_id, duration_secs)
        .map_err(|e| format!("Failed to add session duration: {}", e))?;

    debug!(session_id, duration_secs, "Added session duration");
    Ok(())
}

#[tauri::command]
async fn update_session_title(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    title: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        db.update_session_title(&session_id, title.clone())
            .map_err(|e| format!("Failed to update session title: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let mutation_handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&mutation_handle, mutation).await;
    });

    debug!(session_id, title = %title, "Updated session title");
    Ok(())
}

#[tauri::command]
async fn link_session_to_calendar_event(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    event_id: String,
    event_summary: String,
    event_start: Option<String>,
    event_end: Option<String>,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        db.link_calendar_event(
            &session_id,
            event_id.clone(),
            event_summary.clone(),
            event_start,
            event_end,
        )
        .map_err(|e| format!("Failed to link calendar event: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let mutation_handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&mutation_handle, mutation).await;
    });

    debug!(session_id = %session_id, event_summary = %event_summary, "Linked session to calendar event");
    Ok(())
}

#[tauri::command]
async fn unlink_session_from_calendar_event(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        db.unlink_calendar_event(&session_id)
            .map_err(|e| format!("Failed to unlink calendar event: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: None,
            calendar_event_status: None,
            calendar_event_summary: None,
            calendar_event_start: None,
            calendar_event_end: None,
            meeting_class: None,
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&app_handle, mutation).await;
    });

    debug!(session_id, "Unlinked session from calendar event");
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct CalendarEventRefreshResult {
    status: String,
    event: Option<oauth::CalendarEvent>,
}

#[derive(Serialize)]
struct ServerCalendarSyncRequest<'a> {
    vault_id: Option<&'a str>,
    calendar_metrics_config: Option<&'a CalendarMetricsConfigInput>,
    force_refresh: bool,
}

#[derive(Deserialize, Serialize)]
struct ServerCalendarSyncResponse {
    changed_session_count: i32,
    #[allow(dead_code)]
    fetched_event_count: usize,
    #[allow(dead_code)]
    materialized_session_count: usize,
}

#[derive(Serialize)]
struct ServerCalendarRefreshLinkedRequest<'a> {
    session_id: &'a str,
    event_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongImportRequest<'a> {
    vault_id: &'a str,
    session_id: &'a str,
    force_refresh: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongAccountImportRequest<'a> {
    vault_id: &'a str,
    account_id: &'a str,
    lookback_days: Option<i64>,
    force_refresh: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongImportResponse {
    vault_id: String,
    session_id: String,
    calendar_event_id: String,
    matched_calls: usize,
    imported_calls: usize,
    missing_transcripts: usize,
    transcript_segments_upserted: usize,
    account_matched: bool,
    cached: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongAccountImportResponse {
    vault_id: String,
    account_id: String,
    lookback_days: i64,
    scanned_calls: usize,
    matched_calls: usize,
    created_sessions: usize,
    linked_sessions: usize,
    imported_transcripts: usize,
    cached_transcripts: usize,
    missing_transcripts: usize,
    transcript_segments_upserted: usize,
    account_conflicts: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongIntegrationStatus {
    configured: bool,
    enabled: bool,
    vault_id: String,
    auth_type: Option<String>,
    oauth_available: bool,
    api_base_url: Option<String>,
    gong_workspace_id: Option<String>,
    access_key_last_four: Option<String>,
    can_manage: bool,
    status: String,
    completed_at: Option<String>,
    last_error: Option<String>,
    calls_imported: i64,
    last_tested_at: Option<String>,
    last_test_succeeded: Option<bool>,
    last_test_error: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongOAuthStart {
    authorization_url: String,
    expires_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerSaveGongIntegrationRequest<'a> {
    vault_id: &'a str,
    access_key: Option<&'a str>,
    access_key_secret: Option<&'a str>,
    api_base_url: &'a str,
    gong_workspace_id: Option<&'a str>,
    enabled: bool,
    test_connection: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerVaultIntegrationRequest<'a> {
    vault_id: &'a str,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerGongTestResponse {
    ok: bool,
    tested_at: String,
}

#[tauri::command]
async fn import_gong_transcript(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    vault_id: String,
    force_refresh: Option<bool>,
) -> Result<ServerGongImportResponse, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("The meeting is not in the active workspace".to_string());
    }

    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/integrations/gong/import-session",
        server_url.trim_end_matches('/')
    );
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|error| format!("Failed to create Gong account import client: {error}"))?
        .post(url)
        .bearer_auth(&access_token)
        .json(&ServerGongImportRequest {
            vault_id: &vault_id,
            session_id: &session_id,
            force_refresh: force_refresh.unwrap_or(false),
        })
        .send()
        .await
        .map_err(|error| format!("Failed to call Gong import: {error}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Gong import failed ({status}): {body}"));
    }
    let result = response
        .json::<ServerGongImportResponse>()
        .await
        .map_err(|error| format!("Failed to parse Gong import response: {error}"))?;

    let _gate = state.background_write_gate.lock().await;
    sync::pull_user_data_after_server_mutation(&app_handle, state.inner(), &access_token)
        .await
        .map_err(|error| format!("Gong transcript imported but local refresh failed: {error}"))?;

    Ok(result)
}

#[tauri::command]
async fn import_gong_account_context(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    vault_id: String,
    lookback_days: Option<i64>,
    force_refresh: Option<bool>,
) -> Result<ServerGongAccountImportResponse, String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let server_url = sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/integrations/gong/import-account",
        server_url.trim_end_matches('/')
    );
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|error| format!("Failed to create Gong account import client: {error}"))?
        .post(url)
        .bearer_auth(&access_token)
        .json(&ServerGongAccountImportRequest {
            vault_id: &vault_id,
            account_id: &account_id,
            lookback_days,
            force_refresh: force_refresh.unwrap_or(false),
        })
        .send()
        .await
        .map_err(|error| format!("Failed to call Gong account import: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Gong account import").await);
    }
    let result = response
        .json::<ServerGongAccountImportResponse>()
        .await
        .map_err(|error| format!("Failed to parse Gong account import response: {error}"))?;

    let _gate = state.background_write_gate.lock().await;
    sync::pull_user_data_after_server_mutation(&app_handle, state.inner(), &access_token)
        .await
        .map_err(|error| {
            format!("Gong account context imported but local refresh failed: {error}")
        })?;
    Ok(result)
}

fn require_active_gong_vault(state: &AppState, vault_id: &str) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(state)?;
    if active_vault_ids.contains(vault_id) {
        Ok(())
    } else {
        Err("The workspace is not active".to_string())
    }
}

async fn gong_access_token_and_server(
    app_handle: &tauri::AppHandle,
) -> Result<(String, String), String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(app_handle)
        .await
        .map_err(|error| error.to_string())?;
    Ok((access_token, sync::SyncConfig::default().server_url))
}

async fn gong_error(response: reqwest::Response, action: &str) -> String {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    format!("{action} failed ({status}): {body}")
}

#[tauri::command]
async fn get_gong_integration(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
) -> Result<ServerGongIntegrationStatus, String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let (access_token, server_url) = gong_access_token_and_server(&app_handle).await?;
    let response = reqwest::Client::new()
        .get(format!(
            "{}/api/integrations/gong/status",
            server_url.trim_end_matches('/')
        ))
        .bearer_auth(access_token)
        .query(&[("vaultId", vault_id)])
        .send()
        .await
        .map_err(|error| format!("Failed to load Gong integration: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Load Gong integration").await);
    }
    response
        .json::<ServerGongIntegrationStatus>()
        .await
        .map_err(|error| format!("Failed to parse Gong integration: {error}"))
}

#[tauri::command]
async fn start_gong_oauth(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
) -> Result<ServerGongOAuthStart, String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let (access_token, server_url) = gong_access_token_and_server(&app_handle).await?;
    let response = reqwest::Client::new()
        .post(format!(
            "{}/api/integrations/gong/oauth/start",
            server_url.trim_end_matches('/')
        ))
        .bearer_auth(access_token)
        .json(&ServerVaultIntegrationRequest {
            vault_id: &vault_id,
        })
        .send()
        .await
        .map_err(|error| format!("Failed to start Gong OAuth: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Start Gong OAuth").await);
    }
    response
        .json::<ServerGongOAuthStart>()
        .await
        .map_err(|error| format!("Failed to parse Gong OAuth response: {error}"))
}

#[tauri::command]
async fn save_gong_integration(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    access_key: Option<String>,
    access_key_secret: Option<String>,
    api_base_url: String,
    gong_workspace_id: Option<String>,
    enabled: bool,
    test_connection: Option<bool>,
) -> Result<ServerGongIntegrationStatus, String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let (access_token, server_url) = gong_access_token_and_server(&app_handle).await?;
    let response = reqwest::Client::new()
        .put(format!(
            "{}/api/integrations/gong/config",
            server_url.trim_end_matches('/')
        ))
        .bearer_auth(access_token)
        .json(&ServerSaveGongIntegrationRequest {
            vault_id: &vault_id,
            access_key: access_key.as_deref(),
            access_key_secret: access_key_secret.as_deref(),
            api_base_url: &api_base_url,
            gong_workspace_id: gong_workspace_id.as_deref(),
            enabled,
            test_connection: test_connection.unwrap_or(false),
        })
        .send()
        .await
        .map_err(|error| format!("Failed to save Gong integration: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Save Gong integration").await);
    }
    response
        .json::<ServerGongIntegrationStatus>()
        .await
        .map_err(|error| format!("Failed to parse Gong integration: {error}"))
}

#[tauri::command]
async fn test_gong_integration(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
) -> Result<ServerGongTestResponse, String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let (access_token, server_url) = gong_access_token_and_server(&app_handle).await?;
    let response = reqwest::Client::new()
        .post(format!(
            "{}/api/integrations/gong/test",
            server_url.trim_end_matches('/')
        ))
        .bearer_auth(access_token)
        .json(&ServerVaultIntegrationRequest {
            vault_id: &vault_id,
        })
        .send()
        .await
        .map_err(|error| format!("Failed to test Gong integration: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Test Gong integration").await);
    }
    response
        .json::<ServerGongTestResponse>()
        .await
        .map_err(|error| format!("Failed to parse Gong test result: {error}"))
}

#[tauri::command]
async fn disconnect_gong_integration(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
) -> Result<(), String> {
    require_active_gong_vault(state.inner(), &vault_id)?;
    let (access_token, server_url) = gong_access_token_and_server(&app_handle).await?;
    let response = reqwest::Client::new()
        .delete(format!(
            "{}/api/integrations/gong/config",
            server_url.trim_end_matches('/')
        ))
        .bearer_auth(access_token)
        .query(&[("vaultId", vault_id)])
        .send()
        .await
        .map_err(|error| format!("Failed to disconnect Gong: {error}"))?;
    if !response.status().is_success() {
        return Err(gong_error(response, "Disconnect Gong integration").await);
    }
    Ok(())
}

async fn post_server_calendar_sync(
    handle: &tauri::AppHandle,
    state: &AppState,
    endpoint: &str,
    calendar_metrics_config: Option<&CalendarMetricsConfigInput>,
    force_refresh: bool,
) -> Result<i32, String> {
    let payload = post_server_calendar_sync_detailed(
        handle,
        state,
        endpoint,
        calendar_metrics_config,
        false,
        force_refresh,
    )
    .await?;

    Ok(payload.changed_session_count)
}

async fn post_server_calendar_sync_detailed(
    handle: &tauri::AppHandle,
    state: &AppState,
    endpoint: &str,
    calendar_metrics_config: Option<&CalendarMetricsConfigInput>,
    skip_local_hydration: bool,
    force_refresh: bool,
) -> Result<ServerCalendarSyncResponse, String> {
    ensure_admin_workspace_writes_disabled(handle, "calendar sync")?;
    let calendar_sync_on = handle
        .try_state::<sync::SyncManagerState>()
        .map(|s| {
            s.calendar_sync_enabled
                .load(std::sync::atomic::Ordering::Relaxed)
        })
        .unwrap_or(false);
    if !calendar_sync_on {
        return Ok(ServerCalendarSyncResponse {
            changed_session_count: 0,
            fetched_event_count: 0,
            materialized_session_count: 0,
        });
    }

    let Some(vault_id) = get_primary_active_workspace_vault_id(state) else {
        tracing::warn!(
            "Skipping server calendar sync because no active workspace vault is configured"
        );
        return Ok(ServerCalendarSyncResponse {
            changed_session_count: 0,
            fetched_event_count: 0,
            materialized_session_count: 0,
        });
    };

    let access_token = sync::CloudSyncClient::get_valid_access_token(handle)
        .await
        .map_err(|e| e.to_string())?;
    let server_url = sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/auth/calendar/{}",
        server_url.trim_end_matches('/'),
        endpoint
    );

    let response = reqwest::Client::new()
        .post(&url)
        .bearer_auth(access_token)
        .json(&ServerCalendarSyncRequest {
            vault_id: Some(vault_id.as_str()),
            calendar_metrics_config,
            force_refresh,
        })
        .send()
        .await
        .map_err(|e| format!("Failed to call server calendar sync: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Server calendar sync failed ({}): {}",
            status, body
        ));
    }

    let payload = response
        .json::<ServerCalendarSyncResponse>()
        .await
        .map_err(|e| format!("Failed to parse server calendar sync response: {}", e))?;

    let should_hydrate_local_calendar_state = !skip_local_hydration
        && (payload.changed_session_count > 0 || payload.materialized_session_count > 0);

    if should_hydrate_local_calendar_state {
        let _gate = state.background_write_gate.lock().await;
        if let Err(error) = sync::trigger_sync_internal(
            handle.clone(),
            state,
            false,
            sync::SyncTriggerSource::Background,
        )
        .await
        {
            tracing::warn!(
                error = %error,
                changed_session_count = payload.changed_session_count,
                materialized_session_count = payload.materialized_session_count,
                "Calendar server sync finished but local hydration failed"
            );
            sync::trigger_sync_soon(handle.clone());
        }
    }

    Ok(payload)
}

async fn refresh_linked_calendar_event_on_server(
    handle: &tauri::AppHandle,
    session_id: &str,
    event_id: &str,
) -> Result<CalendarEventRefreshResult, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(handle)
        .await
        .map_err(|e| e.to_string())?;
    let server_url = sync::SyncConfig::default().server_url;
    let url = format!(
        "{}/api/auth/calendar/refresh-linked",
        server_url.trim_end_matches('/')
    );

    let response = reqwest::Client::new()
        .post(&url)
        .bearer_auth(access_token)
        .json(&ServerCalendarRefreshLinkedRequest {
            session_id,
            event_id,
        })
        .send()
        .await
        .map_err(|e| format!("Failed to refresh linked calendar event on server: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Server linked calendar event refresh failed ({}): {}",
            status, body
        ));
    }

    let result = response
        .json::<CalendarEventRefreshResult>()
        .await
        .map_err(|e| format!("Failed to parse server calendar refresh response: {}", e))?;

    if result.status != "linked" {
        sync::trigger_sync_soon(handle.clone());
    }

    Ok(result)
}

/// Refresh a linked calendar event for a session.
/// - If the event no longer exists in Google Calendar, unlink it from the session.
/// - If the event exists but changed (time/title), sync the session metadata.
#[tauri::command]
async fn refresh_linked_calendar_event(
    app_handle: tauri::AppHandle,
    _state: State<'_, AppState>,
    session_id: String,
    event_id: String,
) -> Result<CalendarEventRefreshResult, String> {
    refresh_linked_calendar_event_on_server(&app_handle, &session_id, &event_id).await
}

#[tauri::command]
async fn share_session_with_team(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let target_vault_id = {
        let vm_guard = state.vault_manager.lock().map_err(|e| e.to_string())?;
        if let Some(vm) = vm_guard.as_ref() {
            if let Ok(active_chat_vault) = vm.get_active_vault_id_for_chat() {
                if let Some(active_chat_vault) = active_chat_vault {
                    Some(active_chat_vault)
                } else {
                    vm.get_first_vault().ok().map(|v| v.id)
                }
            } else {
                vm.get_first_vault().ok().map(|v| v.id)
            }
        } else {
            None
        }
    };

    let target_vault_id = target_vault_id.ok_or("No vault available for sharing")?;

    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.set_session_vault_id(&session_id, Some(&target_vault_id))
            .map_err(|e| format!("Failed to share session: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so session lists refresh without manual reload.
    emit_sessions_updated(&app_handle);

    Ok(())
}

#[tauri::command]
async fn resolve_account_local_id(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Option<String>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match db.get_account(trimmed) {
        Ok(_) => Ok(Some(trimmed.to_string())),
        Err(_) => {
            let vault = require_primary_active_workspace_vault_id(&state)?;
            db.merged_account_target(trimmed, Some(&vault))
                .map_err(|e| e.to_string())
        }
    }
}

#[tauri::command]
async fn resolve_session_local_id(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<String>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match db.try_get_session(trimmed) {
        Ok(Some(_)) => Ok(Some(trimmed.to_string())),
        _ => Ok(None),
    }
}

#[tauri::command]
async fn resolve_account_canonical_id(
    _state: State<'_, AppState>,
    account_id: String,
) -> Result<Option<String>, String> {
    // Identity: local id IS the canonical UUID now.
    Ok(Some(account_id))
}

#[tauri::command]
async fn resolve_account_canonical_ids(
    _state: State<'_, AppState>,
    account_ids: Vec<String>,
) -> Result<Vec<Option<String>>, String> {
    Ok(account_ids.into_iter().map(Some).collect())
}

#[tauri::command]
async fn resolve_session_canonical_id(
    _state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<String>, String> {
    Ok(Some(session_id))
}

#[tauri::command]
async fn resolve_session_canonical_ids(
    _state: State<'_, AppState>,
    session_ids: Vec<String>,
) -> Result<Vec<Option<String>>, String> {
    Ok(session_ids.into_iter().map(Some).collect())
}

#[tauri::command]
async fn get_current_session_id(state: State<'_, AppState>) -> Result<Option<String>, String> {
    let current = state.current_session_id.lock().map_err(|e| e.to_string())?;
    Ok(current.clone())
}

#[tauri::command]
async fn set_current_session_id(
    state: State<'_, AppState>,
    session_id: Option<String>,
) -> Result<(), String> {
    let mut current = state.current_session_id.lock().map_err(|e| e.to_string())?;
    tracing::debug!(session_id = ?session_id, "Set current session ID");
    *current = session_id;
    Ok(())
}

fn sanitize_name_for_slug(name: &str) -> Option<String> {
    let mut slug = String::with_capacity(name.len());
    let mut last_was_dash = false;

    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_was_dash = false;
        } else if !last_was_dash {
            slug.push('-');
            last_was_dash = true;
        }
    }

    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        None
    } else {
        Some(slug)
    }
}

fn default_webapp_base_url() -> String {
    if let Some(explicit) = option_env!("IDA_WEBAPP_URL") {
        let explicit = explicit.trim();
        if !explicit.is_empty() {
            return explicit.to_string();
        }
    }

    "http://localhost:5173".to_string()
}

#[tauri::command]
async fn get_session_share_link(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session cloud id: {}", e))?
    };

    let mut vault_slug: Option<String> = None;
    if let Some(session_vault_id) = session_with_cloud.vault_id.as_deref() {
        if let Ok(cloud_vaults) = sync::list_cloud_vaults(app_handle).await {
            if let Some(vault) = cloud_vaults
                .iter()
                .find(|vault| vault.vault_id == session_vault_id)
            {
                vault_slug = sanitize_name_for_slug(&vault.name);
            }
        }
    }

    let vault_slug = vault_slug.unwrap_or_else(|| "workspace".to_string());

    let base = default_webapp_base_url();
    let base = base.trim_end_matches('/');
    Ok(format!(
        "{}/{}/sessions/{}",
        base, vault_slug, session_with_cloud.id
    ))
}

#[tauri::command]
async fn get_account_share_link(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<String, String> {
    let account_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        ensure_account_in_active_workspace(&state, db, &account_id)?;
        db.get_account(&account_id)
            .map_err(|e| format!("Failed to get account cloud id: {}", e))?
    };

    let mut vault_slug: Option<String> = None;
    if let Some(account_vault_id) = account_with_cloud.vault_id.as_deref() {
        if let Ok(cloud_vaults) = sync::list_cloud_vaults(app_handle).await {
            if let Some(vault) = cloud_vaults
                .iter()
                .find(|vault| vault.vault_id == account_vault_id)
            {
                vault_slug = sanitize_name_for_slug(&vault.name);
            }
        }
    }

    let vault_slug = vault_slug.unwrap_or_else(|| "workspace".to_string());

    let account_slug = account_with_cloud
        .slug
        .filter(|s| !s.is_empty())
        .or_else(|| sanitize_name_for_slug(&account_with_cloud.name))
        .unwrap_or_else(|| account_with_cloud.id.clone());

    let base = default_webapp_base_url();
    let base = base.trim_end_matches('/');
    Ok(format!("{}/{}/accounts/{}", base, vault_slug, account_slug))
}

#[tauri::command]
async fn open_session_by_link(
    state: State<'_, AppState>,
    session_link: String,
) -> Result<String, String> {
    let trimmed = session_link.trim();
    let webapp_base = default_webapp_base_url();
    let webapp_prefix = format!("{}/open/session/", webapp_base.trim_end_matches('/'));

    let path_session_id = trimmed
        .find("/sessions/")
        .map(|idx| &trimmed[idx + "/sessions/".len()..])
        .and_then(|tail| tail.split(['/', '?', '#']).next())
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let cloud_id = trimmed
        .strip_prefix("ida-community://session/")
        .or_else(|| trimmed.strip_prefix("session://"))
        .or(path_session_id)
        .or_else(|| trimmed.strip_prefix(&webapp_prefix))
        .or_else(|| trimmed.strip_prefix("http://localhost:5173/open/session/"))
        .or_else(|| trimmed.strip_prefix("http://127.0.0.1:5173/open/session/"))
        .unwrap_or(trimmed)
        .trim();

    if cloud_id.is_empty() {
        return Err("Invalid session link".to_string());
    }

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    // Identity: cloud_id IS the local id. Verify the session exists.
    let session = db
        .try_get_session(cloud_id)
        .map_err(|e| format!("Failed to open session: {}", e))?
        .ok_or("Session not found. Make sure it has synced.")?;
    let session_id = session.id.clone();

    if let Ok(mut current) = state.current_session_id.lock() {
        *current = Some(session_id.clone());
    }

    Ok(session_id)
}

#[derive(serde::Deserialize)]
struct ImportedTranscriptTurn {
    speaker: String,
    content: String,
}

#[tauri::command]
async fn import_session_transcript(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    turns: Vec<ImportedTranscriptTurn>,
) -> Result<usize, String> {
    ensure_admin_workspace_writes_disabled(&app_handle, "transcript import")?;
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let count = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        let session = db.get_session(&session_id).map_err(|e| e.to_string())?;
        if !session
            .vault_id
            .as_ref()
            .is_some_and(|id| active_vault_ids.contains(id))
        {
            return Err("Meeting is not in the active workspace".into());
        }
        let turns: Vec<_> = turns
            .into_iter()
            .map(|turn| (turn.speaker, turn.content))
            .collect();
        db.import_transcription_turns(&session_id, &turns)
            .map_err(|e| e.to_string())?
    };
    emit_unit_event_all_windows(&app_handle, "data-saved");
    sync::trigger_sync_soon(app_handle);
    Ok(count)
}

#[tauri::command]
async fn save_session_transcription(
    state: State<'_, AppState>,
    session_id: String,
    speaker: String,
    content: String,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let session = db
        .get_session(&session_id)
        .map_err(|e| format!("Failed to get session: {}", e))?;
    let vault_id = session
        .vault_id
        .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("Session is not in the active workspace".to_string());
    }

    db.save_transcription(&session_id, speaker, content)
        .map_err(|e| format!("Failed to save transcription: {}", e))
}

#[tauri::command]
async fn save_session_chat_message(
    state: State<'_, AppState>,
    session_id: String,
    role: String,
    content: String,
    sources: Option<String>,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let session = db
        .get_session(&session_id)
        .map_err(|e| format!("Failed to get session: {}", e))?;
    let vault_id = session
        .vault_id
        .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("Session is not in the active workspace".to_string());
    }

    db.save_chat_message(&session_id, role, content, sources)
        .map_err(|e| format!("Failed to save chat message: {}", e))
}

#[tauri::command]
async fn save_session_recommendation(
    state: State<'_, AppState>,
    session_id: String,
    content: String,
    sources: String,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let session = db
        .get_session(&session_id)
        .map_err(|e| format!("Failed to get session: {}", e))?;
    let vault_id = session
        .vault_id
        .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("Session is not in the active workspace".to_string());
    }

    db.save_recommendation(&session_id, content, sources)
        .map_err(|e| format!("Failed to save recommendation: {}", e))
}

#[tauri::command]
async fn save_session_note(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: Option<String>,
    title: Option<String>,
    content: String,
    note_id: Option<String>,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_id =
        session_id.ok_or_else(|| "Session notes must be linked to a session".to_string())?;

    // Log what we're being asked to save - this helps debug sync issues
    let content_preview = if content.len() > 100 {
        &content[..100]
    } else {
        &content
    };
    info!(session_id = ?session_id, note_id = ?note_id, content_len = content.len(), content_preview = %content_preview, "save_session_note called");

    let (result_id, note_with_cloud, previous_content) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        let previous_content = if let Some(ref id) = note_id {
            db.get_note(id).ok().flatten().map(|note| note.content)
        } else {
            db.get_session_note(&session_id)
                .ok()
                .flatten()
                .map(|note| note.content)
        };

        let (id, _cloud_id) = db
            .save_note_with_cloud_id(
                Some(session_id.clone()),
                title,
                content.clone(),
                note_id.clone(),
            )
            .map_err(|e| format!("Failed to save note: {}", e))?;

        let note = db
            .get_note(&id)
            .map_err(|e| format!("Failed to get note: {}", e))?
            .ok_or_else(|| "Note not found".to_string())?;

        (id, note, previous_content)
    };

    info!(note_id = %result_id, session_cloud_id = ?note_with_cloud.session_id, "Note saved and will broadcast");

    // Broadcast mutation over WebSocket
    let action = if note_id.is_some() {
        realtime::MutationAction::Update
    } else {
        realtime::MutationAction::Create
    };
    let mutation = realtime::SyncMessage::SessionNote(realtime::SessionNoteMutation {
        action,
        id: note_with_cloud.id.clone(),
        data: Some(realtime::SessionNoteData {
            session_id: note_with_cloud.session_id.unwrap_or_default(),
            title: note_with_cloud.title,
            content: note_with_cloud.content,
            crdt_state: None,
            created_at: note_with_cloud.created_at,
            updated_at: note_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    let removed_image_urls = compute_removed_note_image_urls(previous_content.as_deref(), &content);
    purge_unreferenced_note_images(
        &app_handle,
        &state,
        removed_image_urls,
        Some(result_id.clone()),
        None,
    )
    .await;

    // Fan out local note saves to sibling windows immediately.
    emit_unit_event_all_windows(&app_handle, "session-notes-updated");

    // Emit event for UI to show "Saved" indicator.
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(result_id)
}

#[tauri::command]
async fn get_session_note(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<sessions::Note>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let result = db
        .get_session_note(&session_id)
        .map_err(|e| format!("Failed to get note: {}", e))?;

    // Log what we're returning - helps debug sync issues
    match &result {
        Some(note) => {
            let content_len = note.content.len();
            let content_preview: String = note.content.chars().take(100).collect();
            debug!(session_id = %session_id, note_id = %note.id, content_len, content_preview = %content_preview, "get_session_note returning note");
        }
        None => {
            debug!(session_id = %session_id, "get_session_note returning None");
        }
    }

    Ok(result)
}

const HOME_ACTIVITY_DEFAULT_LIMIT: usize = 18;
const HOME_ACTIVITY_MAX_LIMIT: usize = 100;

fn normalize_home_activity_limit(limit: Option<usize>) -> usize {
    limit
        .unwrap_or(HOME_ACTIVITY_DEFAULT_LIMIT)
        .clamp(1, HOME_ACTIVITY_MAX_LIMIT)
}

#[tauri::command]
async fn get_session_notes_for_sessions(
    state: State<'_, AppState>,
    session_ids: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<sessions::Note>, String> {
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_session_notes_for_sessions(
        &session_ids,
        &active_vault_ids,
        normalize_home_activity_limit(limit),
    )
    .map_err(|e| format!("Failed to get session notes: {}", e))
}

#[tauri::command]
async fn get_all_sessions(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    include_shared: Option<bool>,
) -> Result<Vec<sessions::Session>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let owner_email = get_active_profile_email(&app_handle);
    let include_shared = include_shared.unwrap_or(false);

    let mut sessions = db
        .get_all_sessions(owner_email.as_deref(), include_shared)
        .map_err(|e| format!("Failed to get sessions: {}", e))?;

    if let Some(active_vault_ids) = get_active_workspace_vault_ids(&state) {
        sessions.retain(|session| {
            session
                .vault_id
                .as_ref()
                .map(|vault_id| active_vault_ids.contains(vault_id))
                .unwrap_or(false)
        });
    }

    Ok(sessions)
}

#[tauri::command]
async fn get_sessions_page(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: Option<String>,
    include_shared: Option<bool>,
    limit: Option<usize>,
    offset: Option<usize>,
    search_query: Option<String>,
    account_id: Option<String>,
    filter_option: Option<String>,
    time_filter: Option<String>,
    sort_option: Option<String>,
) -> Result<sessions::SessionPageResult, String> {
    let requested_vault_id = vault_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let active_vault_ids_vec: Vec<String> = if let Some(vault_id) = requested_vault_id {
        vec![vault_id]
    } else {
        require_active_workspace_vault_ids(&state)?
            .into_iter()
            .collect()
    };
    if active_vault_ids_vec.is_empty() {
        return Ok(sessions::SessionPageResult {
            sessions: Vec::new(),
            session_ids_with_notes: Vec::new(),
            total_count: 0,
            unfiltered_count: 0,
            has_more: false,
        });
    }

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let owner_email = get_active_profile_email(&app_handle);
    let include_shared = include_shared.unwrap_or(false);
    let limit = limit.unwrap_or(100).clamp(1, 500);
    let offset = offset.unwrap_or(0);

    db.get_sessions_page(
        owner_email.as_deref(),
        include_shared,
        &active_vault_ids_vec,
        search_query.as_deref(),
        account_id.as_deref(),
        filter_option.as_deref(),
        time_filter.as_deref(),
        sort_option.as_deref(),
        limit,
        offset,
    )
    .map_err(|e| format!("Failed to get sessions page: {}", e))
}

#[tauri::command]
async fn global_search(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<sessions::GlobalSearchResults, String> {
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.global_search(&query, limit.unwrap_or(20), &active_vault_ids)
        .map_err(|e| format!("Failed to search: {}", e))
}

#[tauri::command]
async fn delete_session(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    // Get cloud_id and perform deletion within a block to release the lock before await
    let cloud_id_for_mutation = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        // Get cloud_id before deletion for tombstone
        let cloud_id = Some(session_id.clone());

        db.delete_session(&session_id)
            .map_err(|e| format!("Failed to delete session: {}", e))?;

        // Record tombstone for sync if we have a cloud_id
        if let Some(ref cid) = cloud_id {
            let _ = db.add_tombstone("session", cid);
        }

        cloud_id
    };

    // Broadcast mutation over WebSocket in background so the command returns immediately.
    // send_mutation can block waiting on outbound_tx or pending_mutations locks if a
    // flush is in progress, which would cause the frontend invoke() to hang.
    if let Some(cloud_id) = cloud_id_for_mutation {
        tauri::async_runtime::spawn(async move {
            let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
                action: realtime::MutationAction::Delete,
                id: cloud_id,
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            });
            let _ = realtime::send_mutation(&app_handle, mutation).await;
        });
    }

    Ok(())
}

#[tauri::command]
async fn clear_session_transcriptions(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.clear_session_transcriptions(&session_id)
        .map_err(|e| format!("Failed to clear transcriptions: {}", e))
}

#[tauri::command]
async fn clear_session_chat_messages(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.clear_session_chat_messages(&session_id)
        .map_err(|e| format!("Failed to clear chat messages: {}", e))
}

#[tauri::command]
async fn get_session_data(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let session = db
        .get_session(&session_id)
        .map_err(|e| format!("Failed to get session: {}", e))?;
    let transcriptions = db
        .get_session_transcriptions(&session_id)
        .map_err(|e| format!("Failed to get transcriptions: {}", e))?;
    let chat_messages = db
        .get_session_chat_messages(&session_id)
        .map_err(|e| format!("Failed to get chat messages: {}", e))?;
    let recommendations = db
        .get_session_recommendations(&session_id)
        .map_err(|e| format!("Failed to get recommendations: {}", e))?;

    Ok(serde_json::json!({
        "session": session,
        "transcriptions": transcriptions,
        "chatMessages": chat_messages,
        "recommendations": recommendations,
    }))
}

#[tauri::command]
async fn generate_meeting_notes(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    eprintln!(
        "[DEBUG] generate_meeting_notes called for session {}",
        session_id
    );

    // Get transcriptions - scope the lock to avoid holding it across await
    let transcriptions = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        // Get all transcriptions for this session
        db.get_session_transcriptions(&session_id)
            .map_err(|e| format!("Failed to get transcriptions: {}", e))?
    }; // Lock is dropped here

    if transcriptions.is_empty() {
        return Err("No transcriptions found for this session".to_string());
    }

    // Build a formatted transcript
    let mut transcript = String::new();
    for transcription in transcriptions {
        transcript.push_str(&format!(
            "{}: {}\n",
            transcription.speaker, transcription.content
        ));
    }

    eprintln!("[DEBUG] Built transcript with {} chars", transcript.len());

    // Generate notes using the chat module
    let notes = chat::generate_meeting_notes_from_transcript(&transcript)
        .await
        .map_err(|e| format!("Failed to generate notes: {}", e))?;

    eprintln!("[DEBUG] Generated notes with {} chars", notes.len());
    Ok(notes)
}

#[tauri::command]
async fn enhance_session_notes(
    state: State<'_, AppState>,
    session_id: String,
    current_notes: String,
    preserve_original: bool,
) -> Result<String, String> {
    // Get transcriptions - scope the lock to avoid holding it across await
    let transcriptions = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.get_session_transcriptions(&session_id)
            .map_err(|e| format!("Failed to get transcriptions: {}", e))?
    };

    if transcriptions.is_empty() {
        return Err("No transcriptions found for this session".to_string());
    }

    let mut transcript = String::new();
    for transcription in transcriptions {
        transcript.push_str(&format!(
            "{}: {}\n",
            transcription.speaker, transcription.content
        ));
    }

    let enhanced =
        chat::generate_enhanced_session_notes(&current_notes, &transcript, preserve_original)
            .await
            .map_err(|e| format!("Failed to enhance notes: {}", e))?;

    Ok(enhanced)
}

fn normalize_suggested_task_due_date(value: Option<String>) -> Option<String> {
    let trimmed = value?.trim().to_string();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return None;
    }

    chrono::NaiveDate::parse_from_str(&trimmed, "%Y-%m-%d")
        .ok()
        .map(|_| trimmed)
}

fn normalize_suggested_task_assignees(
    values: Vec<String>,
    allowed_emails_by_lower: &HashMap<String, String>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();

    for value in values {
        let lower = value.trim().to_lowercase();
        if lower.is_empty() || !seen.insert(lower.clone()) {
            continue;
        }
        if let Some(canonical) = allowed_emails_by_lower.get(&lower) {
            normalized.push(canonical.clone());
        }
    }

    normalized
}

#[tauri::command]
async fn suggest_session_tasks(
    state: State<'_, AppState>,
    session_id: String,
    current_notes: Option<String>,
    account_name: Option<String>,
    org_users: Option<Vec<chat::TaskSuggestionOrgUser>>,
    current_user_email: Option<String>,
) -> Result<Vec<chat::SessionTaskSuggestion>, String> {
    let (transcriptions, account_assignee_emails) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let transcriptions = db
            .get_session_transcriptions(&session_id)
            .map_err(|e| format!("Failed to get transcriptions: {}", e))?;
        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let account_assignee_emails = match session.account_id {
            Some(account_id) => Some(
                db.get_account(&account_id)
                    .map_err(|e| format!("Failed to get linked account: {}", e))?
                    .assignees,
            ),
            None => None,
        };

        (transcriptions, account_assignee_emails)
    };

    if transcriptions.is_empty() {
        return Err("No transcriptions found for this session".to_string());
    }

    let mut transcript = String::new();
    let mut transcript_speakers = Vec::new();
    let mut seen_speakers = HashSet::new();
    for transcription in transcriptions {
        let speaker = transcription.speaker.trim();
        if !speaker.is_empty() && seen_speakers.insert(speaker.to_lowercase()) {
            transcript_speakers.push(speaker.to_string());
        }
        transcript.push_str(&format!(
            "{}: {}\n",
            transcription.speaker, transcription.content
        ));
    }

    let users = org_users.unwrap_or_default();
    let mut allowed_emails_by_lower: HashMap<String, String> = HashMap::new();
    if let Some(account_assignee_emails) = &account_assignee_emails {
        for account_email in account_assignee_emails {
            let account_email = account_email.trim();
            if account_email.is_empty() {
                continue;
            }
            let canonical = users
                .iter()
                .map(|user| user.email.trim())
                .find(|email| email.eq_ignore_ascii_case(account_email))
                .unwrap_or(account_email);
            allowed_emails_by_lower.insert(canonical.to_lowercase(), canonical.to_string());
        }
    } else {
        for user in &users {
            let email = user.email.trim();
            if email.is_empty() {
                continue;
            }
            allowed_emails_by_lower.insert(email.to_lowercase(), email.to_string());
        }
        if let Some(email) = current_user_email
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            allowed_emails_by_lower
                .entry(email.to_lowercase())
                .or_insert_with(|| email.to_string());
        }
    }

    let today_iso = chrono::Local::now()
        .date_naive()
        .format("%Y-%m-%d")
        .to_string();
    let suggestions = chat::generate_session_task_suggestions(
        &transcript,
        current_notes.as_deref().unwrap_or(""),
        account_name.as_deref(),
        &users,
        account_assignee_emails.as_deref(),
        &transcript_speakers,
        current_user_email.as_deref(),
        &today_iso,
    )
    .await
    .map_err(|e| format!("Failed to suggest tasks: {}", e))?;

    let mut normalized = Vec::new();
    for suggestion in suggestions.into_iter().take(8) {
        let title = suggestion.title.trim().to_string();
        if title.is_empty() {
            continue;
        }

        let details = suggestion.details.and_then(|value| {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
        let evidence = suggestion.evidence.and_then(|value| {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
        let confidence = suggestion.confidence.map(|value| value.clamp(0.0, 1.0));

        normalized.push(chat::SessionTaskSuggestion {
            title,
            details,
            due_date: normalize_suggested_task_due_date(suggestion.due_date),
            assignee_emails: normalize_suggested_task_assignees(
                suggestion.assignee_emails,
                &allowed_emails_by_lower,
            ),
            evidence,
            confidence,
        });
    }

    Ok(normalized)
}

// =============================================================================
// Account Management Commands
// =============================================================================

#[tauri::command]
async fn enhance_prospects(
    prospects: Vec<chat::ProspectEnhancementInput>,
) -> Result<Vec<chat::ProspectEnhancementSuggestion>, String> {
    if prospects.len() > 25 {
        return Err("Enhance at most 25 prospects at a time".to_string());
    }

    chat::generate_prospect_enhancements(&prospects)
        .await
        .map_err(|error| format!("Failed to enhance prospects: {}", error))
}

#[tauri::command]
async fn discover_prospects(
    app_handle: tauri::AppHandle,
    prompt: String,
    existing_names: Vec<String>,
    existing_domains: Vec<String>,
    progress_id: String,
) -> Result<Vec<chat::ProspectDiscoveryCandidate>, String> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err("A prospecting prompt is required".to_string());
    }
    if prompt.chars().count() > 1_200 {
        return Err("Keep the prospecting prompt under 1,200 characters".to_string());
    }

    let progress_id = progress_id.trim().to_string();
    chat::discover_prospects(prompt, &existing_names, &existing_domains, |progress| {
        let _ = app_handle.emit(
            "prospect-discovery-progress",
            ProspectDiscoveryProgressEvent {
                progress_id: progress_id.clone(),
                progress,
            },
        );
    })
    .await
    .map_err(|error| format!("Failed to discover prospects: {}", error))
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProspectDiscoveryProgressEvent {
    progress_id: String,
    #[serde(flatten)]
    progress: chat::ProspectDiscoveryProgress,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountCustomPropertiesBatchUpdate {
    account_id: String,
    custom_properties: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProspectAttributeRemovalFinished {
    job_id: String,
    attribute_key: String,
    updated_count: usize,
    error: Option<String>,
}

/// Queue a prospect attribute removal and return immediately. Local writes are
/// committed in one transaction; realtime mutations are sent afterward from
/// the same background task.
#[tauri::command]
fn remove_prospect_attribute_background(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    attribute_key: String,
    updates: Vec<AccountCustomPropertiesBatchUpdate>,
) -> Result<String, String> {
    const MAX_BATCH_SIZE: usize = 25_000;
    if attribute_key.trim().is_empty() {
        return Err("Attribute key is required".to_string());
    }
    if updates.len() > MAX_BATCH_SIZE {
        return Err(format!(
            "Attribute removal is limited to {} accounts",
            MAX_BATCH_SIZE
        ));
    }

    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let db = {
        let db_guard = state.session_db.lock().map_err(|error| error.to_string())?;
        db_guard
            .as_ref()
            .cloned()
            .ok_or("Session DB not initialized")?
    };
    let background_write_gate = state.background_write_gate.clone();
    let job_id = uuid::Uuid::new_v4().to_string();
    let task_job_id = job_id.clone();
    let task_attribute_key = attribute_key.trim().to_string();

    tauri::async_runtime::spawn(async move {
        let _write_guard = background_write_gate.lock().await;
        let batch_updates = updates
            .into_iter()
            .map(|update| (update.account_id, update.custom_properties))
            .collect::<Vec<_>>();
        let batch_db = db.clone();
        let result = tokio::task::spawn_blocking(move || {
            let updated_ids = batch_db
                .batch_update_account_custom_properties(&batch_updates, &active_vault_ids)
                .map_err(|error| error.to_string())?;
            updated_ids
                .into_iter()
                .map(|account_id| {
                    batch_db
                        .get_account(&account_id)
                        .map_err(|error| error.to_string())
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .await
        .map_err(|error| format!("Attribute removal task failed: {}", error))
        .and_then(|result| result);
        drop(_write_guard);

        match result {
            Ok(accounts) => {
                let updated_count = accounts.len();

                // The local batch is complete, so release the UI immediately.
                emit_accounts_updated(&app_handle);
                let _ = app_handle.emit("data-saved", ());
                emit_event_all_windows(
                    &app_handle,
                    "prospect-attribute-removal-finished",
                    ProspectAttributeRemovalFinished {
                        job_id: task_job_id,
                        attribute_key: task_attribute_key,
                        updated_count,
                        error: None,
                    },
                );

                // The sync protocol is account-scoped, but these mutations no
                // longer block rendering or user interaction.
                for account in accounts {
                    let mutation = realtime::SyncMessage::Account(realtime::AccountMutation {
                        action: realtime::MutationAction::Update,
                        id: account.id.clone(),
                        data: Some(realtime::AccountData {
                            name: account.name,
                            slug: account.slug.unwrap_or_default(),
                            domain: account.domain,
                            industry: account.industry,
                            stage: account.stage,
                            disqualified_reason: account.disqualified_reason,
                            estimated_deal_size: account.estimated_deal_size,
                            priority: account.priority,
                            people_overrides: account.people_overrides,
                            custom_properties: account.custom_properties,
                            assignees: account.assignees,
                            vault_id: account.vault_id,
                            created_at: account.created_at,
                            updated_at: account.updated_at,
                        }),
                        mutation_id: None,
                        device_id: None,
                        client_ts: None,
                        origin_connection_id: None,
                        server_seq: None,
                        server_ts: None,
                    });
                    if let Err(error) = realtime::send_mutation(&app_handle, mutation).await {
                        warn!(error = %error, "Failed to sync background attribute removal");
                    }
                }
            }
            Err(error) => {
                emit_event_all_windows(
                    &app_handle,
                    "prospect-attribute-removal-finished",
                    ProspectAttributeRemovalFinished {
                        job_id: task_job_id,
                        attribute_key: task_attribute_key,
                        updated_count: 0,
                        error: Some(error),
                    },
                );
            }
        }
    });

    Ok(job_id)
}

#[tauri::command]
async fn create_account(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    name: String,
    domain: Option<String>,
    industry: Option<String>,
    stage: Option<String>,
    estimated_deal_size: Option<i64>,
    priority: Option<String>,
    custom_properties: Option<String>,
) -> Result<String, String> {
    eprintln!(
        "[sync-debug] mutation=create_account source_window={} name={}",
        window.label(),
        name
    );

    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let default_assignees = get_active_profile_email(&app_handle)
        .map(|email| email.trim().to_string())
        .filter(|email| !email.is_empty())
        .map(|email| vec![email])
        .unwrap_or_default();
    let (account_id, account_with_cloud) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        if let Some(raw_domain) = domain.as_deref() {
            let trimmed = raw_domain.trim();
            if !trimmed.is_empty() {
                if let Some(existing_account) = db
                    .find_account_by_domain_in_vault(trimmed, &active_vault_id)
                    .map_err(|e| format!("Failed to lookup account by domain: {}", e))?
                {
                    if custom_properties.is_some() {
                        return Err(format!("Duplicate: {}", existing_account.name));
                    }
                    return Ok(existing_account.id);
                }
            }
        }

        if custom_properties.is_some() {
            let name_only = domain.as_deref().unwrap_or("").trim().is_empty();
            let normalized_name = name.trim().to_lowercase();
            if db
                .get_all_accounts()
                .map_err(|e| e.to_string())?
                .iter()
                .any(|a| {
                    a.vault_id.as_deref() == Some(active_vault_id.as_str())
                        && (name_only || a.domain.as_deref().unwrap_or("").trim().is_empty())
                        && a.name.trim().to_lowercase() == normalized_name
                })
            {
                return Err(format!("Duplicate: {}", name));
            }
        }
        let mut account = db
            .create_account(
                &active_vault_id,
                name.clone(),
                domain.clone(),
                industry.clone(),
                stage.clone(),
                estimated_deal_size,
                priority.clone(),
                custom_properties,
            )
            .map_err(|e| format!("Failed to create account: {}", e))?;

        if !default_assignees.is_empty() {
            db.set_account_assignees(&account.id, default_assignees)
                .map_err(|e| format!("Failed to assign account: {}", e))?;
            account = db
                .get_account(&account.id)
                .map_err(|e| format!("Failed to get account: {}", e))?;
        }

        (account.id.clone(), account)
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Account(realtime::AccountMutation {
        action: realtime::MutationAction::Create,
        id: account_with_cloud.id.clone(),
        data: Some(realtime::AccountData {
            name: account_with_cloud.name,
            slug: account_with_cloud.slug.unwrap_or_default(),
            domain: account_with_cloud.domain,
            industry: account_with_cloud.industry,
            stage: account_with_cloud.stage,
            disqualified_reason: account_with_cloud.disqualified_reason,
            estimated_deal_size: account_with_cloud.estimated_deal_size,
            priority: account_with_cloud.priority,
            people_overrides: account_with_cloud.people_overrides,
            custom_properties: account_with_cloud.custom_properties,
            assignees: account_with_cloud.assignees,
            vault_id: account_with_cloud.vault_id,
            created_at: account_with_cloud.created_at,
            updated_at: account_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so dashboards/views refresh
    emit_accounts_updated(&app_handle);

    Ok(account_id)
}

#[tauri::command]
async fn get_account(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<sessions::Account, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;
    db.get_account(&account_id)
        .map_err(|e| format!("Failed to get account: {}", e))
}

#[tauri::command]
async fn get_all_accounts(state: State<'_, AppState>) -> Result<Vec<sessions::Account>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let mut accounts = db
        .get_all_accounts()
        .map_err(|e| format!("Failed to get accounts: {}", e))?;

    if let Some(active_vault_ids) = get_active_workspace_vault_ids(&state) {
        accounts.retain(|account| {
            account
                .vault_id
                .as_ref()
                .map(|vault_id| active_vault_ids.contains(vault_id))
                .unwrap_or(false)
        });
    }

    Ok(accounts)
}

#[tauri::command]
async fn get_all_accounts_with_stats(
    state: State<'_, AppState>,
) -> Result<Vec<sessions::AccountSummary>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let mut accounts = db
        .get_all_accounts_with_stats()
        .map_err(|e| format!("Failed to get accounts with stats: {}", e))?;

    if let Some(active_vault_ids) = get_active_workspace_vault_ids(&state) {
        accounts.retain(|summary| {
            summary
                .account
                .vault_id
                .as_ref()
                .map(|vault_id| active_vault_ids.contains(vault_id))
                .unwrap_or(false)
        });
    }

    Ok(accounts)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn get_prospects_page(
    state: State<'_, AppState>,
    search_query: Option<String>,
    statuses: Option<Vec<String>>,
    sources: Option<Vec<String>>,
    industries: Option<Vec<String>>,
    enrichment: Option<Vec<String>>,
    minimum_score: Option<f64>,
    only_missing_domain: Option<bool>,
    sort_field: Option<String>,
    sort_custom_field: Option<String>,
    sort_custom_field_type: Option<String>,
    sort_direction: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<sessions::ProspectPageResult, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    if active_vault_ids.is_empty() {
        return Ok(sessions::ProspectPageResult {
            prospects: Vec::new(),
            total_count: 0,
            unfiltered_count: 0,
            has_more: false,
        });
    }

    let db_guard = state.session_db.lock().map_err(|error| error.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    let active_vault_ids = active_vault_ids.into_iter().collect::<Vec<_>>();
    let statuses = statuses.unwrap_or_default();
    let sources = sources.unwrap_or_default();
    let industries = industries.unwrap_or_default();
    let enrichment = enrichment.unwrap_or_default();

    db.get_prospects_page(
        &active_vault_ids,
        search_query.as_deref(),
        &statuses,
        &sources,
        &industries,
        &enrichment,
        minimum_score.unwrap_or(0.0),
        only_missing_domain.unwrap_or(false),
        sort_field.as_deref(),
        sort_custom_field.as_deref(),
        sort_custom_field_type.as_deref(),
        sort_direction.as_deref(),
        limit.unwrap_or(100).clamp(1, 500),
        offset.unwrap_or(0),
    )
    .map_err(|error| format!("Failed to get prospects page: {error}"))
}

#[tauri::command]
async fn get_account_stage_transitions(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<sessions::AccountStageTransition>, String> {
    // Scope to the active workspace's vaults so transitions from other
    // workspaces don't bleed into the home activity timeline as "unknown
    // account" entries.
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_account_stage_transitions(account_id.as_deref(), Some(&active_vault_ids))
        .map_err(|e| format!("Failed to get account stage transitions: {}", e))
}

#[tauri::command]
async fn get_account_updates(
    app_handle: tauri::AppHandle,
    vault_id: String,
    account_id: String,
) -> Result<serde_json::Value, String> {
    let token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let mut url = reqwest::Url::parse(&sync::SyncConfig::default().server_url)
        .map_err(|error| error.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "Invalid server URL")?
        .pop_if_empty()
        .extend([
            "api",
            "sync",
            "vault",
            &vault_id,
            "accounts",
            &account_id,
            "updates",
        ]);
    reqwest::Client::new()
        .get(url)
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())
}

async fn account_merge_request(
    app_handle: &tauri::AppHandle,
    vault_id: &str,
    request: &serde_json::Value,
    write: bool,
) -> Result<reqwest::Response, String> {
    let token = oauth::get_valid_access_token(app_handle).await?;
    let mut url =
        reqwest::Url::parse(&sync::SyncConfig::default().server_url).map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "Invalid server URL")?
        .extend(["api", "sync", "vault", vault_id, "accounts", "merge"]);
    let client = reqwest::Client::new();
    let builder = if write {
        client.post(url).json(request)
    } else {
        client.get(url).query(request)
    };
    let response = builder
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(if write { 30 } else { 4 }))
        .send()
        .await
        .map_err(|_| "Connect to IDA and retry the merge.".to_string())?;
    if !response.status().is_success() {
        let body = response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        return Err(body["message"]
            .as_str()
            .unwrap_or("The account merge service is unavailable.")
            .into());
    }
    Ok(response)
}

#[tauri::command]
async fn get_account_merge_matches(
    app_handle: tauri::AppHandle,
    vault_id: String,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    account_merge_request(&app_handle, &vault_id, &request, false)
        .await?
        .json()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn merge_accounts(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    request: serde_json::Value,
) -> Result<(), String> {
    let response = account_merge_request(&app_handle, &vault_id, &request, true).await?;
    let result: ida_sync::AccountMergeResult = response.json().await.map_err(|e| e.to_string())?;
    sync::trigger_sync_soon(app_handle.clone());
    {
        let guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = guard.as_ref().ok_or("Session DB not initialized")?;
        db.install_account_merges(&result.redirects, &result.account)
            .map_err(|_| "Merge saved. Refresh the account to sync its history.".to_string())?;
    }
    emit_accounts_updated(&app_handle);
    Ok(())
}

#[tauri::command]
async fn update_account(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    account_id: String,
    name: Option<String>,
    domain: Option<String>,
    industry: Option<String>,
    stage: Option<String>,
    disqualified_reason: Option<String>,
    estimated_deal_size: Option<i64>,
    clear_estimated_deal_size: Option<bool>,
    priority: Option<String>,
    clear_priority: Option<bool>,
    parent_account_id: Option<String>,
    clear_parent_account: Option<bool>,
    people_overrides: Option<String>,
    custom_properties: Option<String>,
    expected_custom_properties: Option<String>,
) -> Result<(), String> {
    eprintln!(
        "[sync-debug] mutation=update_account source_window={} account_id={} parent_account_id={:?} clear_parent_account={:?}",
        window.label(),
        account_id,
        parent_account_id,
        clear_parent_account
    );

    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let account_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        if let Some(expected) = expected_custom_properties {
            if account.custom_properties.as_deref().unwrap_or("") != expected {
                return Err("Account properties changed".into());
            }
        }
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        // Convert flat params into Option<Option<i64>> for the DB layer:
        // - clear_estimated_deal_size=true  -> Some(None) (set to null)
        // - estimated_deal_size=Some(v)     -> Some(Some(v)) (set to value)
        // - neither provided                -> None (don't change)
        let deal_size_update: Option<Option<i64>> = if clear_estimated_deal_size.unwrap_or(false) {
            Some(None)
        } else {
            estimated_deal_size.map(Some)
        };

        // Same pattern for priority:
        // - clear_priority=true     -> Some(None) (set to null)
        // - priority=Some(v)        -> Some(Some(v)) (set to value)
        // - neither provided        -> None (don't change)
        let priority_update: Option<Option<String>> = if clear_priority.unwrap_or(false) {
            Some(None)
        } else {
            priority.map(Some)
        };

        db.update_account(
            &account_id,
            name,
            domain,
            industry,
            stage,
            disqualified_reason,
            deal_size_update,
            priority_update,
            people_overrides,
            custom_properties,
        )
        .map_err(|e| format!("Failed to update account: {}", e))?;

        // Parent account update is handled in the same command to avoid frontend race conditions.
        if clear_parent_account.unwrap_or(false) {
            eprintln!(
                "[sync-debug] mutation=update_account parent_action=clear account_id={}",
                account_id
            );
            db.remove_account_parent(&account_id)
                .map_err(|e| format!("Failed to clear parent account: {}", e))?;
        } else if let Some(parent_id) = parent_account_id.as_deref() {
            eprintln!(
                "[sync-debug] mutation=update_account parent_action=set account_id={} parent_account_id={}",
                account_id,
                parent_id
            );
            db.set_account_parent(&account_id, parent_id)
                .map_err(|e| format!("Failed to set parent account: {}", e))?;
        } else {
            eprintln!(
                "[sync-debug] mutation=update_account parent_action=unchanged account_id={}",
                account_id
            );
        }

        match db.get_account_parent(&account_id) {
            Ok(Some(parent)) => {
                eprintln!(
                    "[sync-debug] mutation=update_account parent_after_save account_id={} parent_id={} parent_name={}",
                    account_id,
                    parent.id,
                    parent.name
                );
            }
            Ok(None) => {
                eprintln!(
                    "[sync-debug] mutation=update_account parent_after_save account_id={} parent_id=null",
                    account_id
                );
            }
            Err(err) => {
                eprintln!(
                    "[sync-debug] mutation=update_account parent_after_save_error account_id={} error={}",
                    account_id,
                    err
                );
            }
        }

        db.get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Account(realtime::AccountMutation {
        action: realtime::MutationAction::Update,
        id: account_with_cloud.id.clone(),
        data: Some(realtime::AccountData {
            name: account_with_cloud.name,
            slug: account_with_cloud.slug.unwrap_or_default(),
            domain: account_with_cloud.domain,
            industry: account_with_cloud.industry,
            stage: account_with_cloud.stage,
            disqualified_reason: account_with_cloud.disqualified_reason,
            estimated_deal_size: account_with_cloud.estimated_deal_size,
            priority: account_with_cloud.priority,
            people_overrides: account_with_cloud.people_overrides,
            custom_properties: account_with_cloud.custom_properties,
            assignees: account_with_cloud.assignees,
            vault_id: account_with_cloud.vault_id,
            created_at: account_with_cloud.created_at,
            updated_at: account_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let realtime_handle = app_handle.clone();
    tokio::spawn(async move {
        if tokio::time::timeout(
            std::time::Duration::from_secs(3),
            realtime::send_mutation(&realtime_handle, mutation),
        )
        .await
        .is_err()
        {
            warn!(
                account_id,
                "Timed out broadcasting account update mutation; local save completed"
            );
        }
    });

    // Notify all windows so dashboards/views refresh
    emit_accounts_updated(&app_handle);
    // Emit event for UI to show subtle bottom-bar saved indicator
    let _ = app_handle.emit("data-saved", ());

    Ok(())
}

#[tauri::command]
async fn update_account_assignees(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    assignees: Vec<String>,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let account_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        eprintln!(
            "[sync-debug] mutation=update_account_assignees stage=before-local-write account_id={} current_assignees={:?} requested_assignees={:?} current_updated_at={}",
            account_id,
            account.assignees,
            assignees,
            account.updated_at
        );
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        db.set_account_assignees(&account_id, assignees.clone())
            .map_err(|e| format!("Failed to update assignees: {}", e))?;

        db.get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?
    };
    eprintln!(
        "[sync-debug] mutation=update_account_assignees stage=after-local-write account_id={} persisted_assignees={:?} persisted_updated_at={} cloud_id={} vault_id={:?}",
        account_id,
        account_with_cloud.assignees,
        account_with_cloud.updated_at,
        account_with_cloud.id,
        account_with_cloud.vault_id
    );

    let log_assignees = account_with_cloud.assignees.clone();
    let log_account_id = account_id;
    let log_updated_at = account_with_cloud.updated_at;
    let log_cloud_id = account_with_cloud.id.clone();
    let mutation = realtime::SyncMessage::Account(realtime::AccountMutation {
        action: realtime::MutationAction::Update,
        id: account_with_cloud.id.clone(),
        data: Some(realtime::AccountData {
            name: account_with_cloud.name,
            slug: account_with_cloud.slug.unwrap_or_default(),
            domain: account_with_cloud.domain,
            industry: account_with_cloud.industry,
            stage: account_with_cloud.stage,
            disqualified_reason: account_with_cloud.disqualified_reason,
            estimated_deal_size: account_with_cloud.estimated_deal_size,
            priority: account_with_cloud.priority,
            people_overrides: account_with_cloud.people_overrides,
            custom_properties: account_with_cloud.custom_properties,
            assignees: account_with_cloud.assignees,
            vault_id: account_with_cloud.vault_id,
            created_at: account_with_cloud.created_at,
            updated_at: account_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _guard = account_assignee_mutation_send_lock().lock().await;
        eprintln!(
            "[sync-debug] mutation=update_account_assignees stage=send-realtime account_id={} cloud_id={} assignees={:?} updated_at={}",
            log_account_id,
            log_cloud_id,
            log_assignees,
            log_updated_at
        );
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so dashboards/views refresh
    emit_accounts_updated(&app_handle);
    // Emit event for UI to show subtle bottom-bar saved indicator
    let _ = app_handle.emit("data-saved", ());

    Ok(())
}

#[tauri::command]
async fn delete_account(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<(), String> {
    eprintln!(
        "[sync-debug] mutation=delete_account source_window={} account_id={}",
        window.label(),
        account_id
    );

    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let cloud_id = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let account = match db.get_account(&account_id) {
            Ok(account) => account,
            Err(e) if e.to_string().contains("Query returned no rows") => {
                // Idempotent delete: if the account is already gone locally,
                // treat this as a successful no-op so UI state can reconcile.
                emit_accounts_updated(&app_handle);
                return Ok(());
            }
            Err(e) => return Err(format!("Failed to get account: {}", e)),
        };
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        // Identity: account_id IS cloud_id now.
        let cloud_id = account_id.clone();

        db.delete_account(&account_id)
            .map_err(|e| format!("Failed to delete account: {}", e))?;

        // Record tombstone for sync
        db.add_tombstone("account", &cloud_id)
            .map_err(|e| format!("Failed to add tombstone: {}", e))?;

        cloud_id
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::Account(realtime::AccountMutation {
        action: realtime::MutationAction::Delete,
        id: cloud_id,
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so dashboards/views refresh
    emit_accounts_updated(&app_handle);

    Ok(())
}

#[tauri::command]
async fn find_account_by_domain(
    state: State<'_, AppState>,
    domain: String,
) -> Result<Option<sessions::Account>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.find_account_by_domain(&domain)
        .map_err(|e| format!("Failed to find account by domain: {}", e))
}

#[tauri::command]
async fn set_account_parent(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    member_account_id: String,
    parent_account_id: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    db.set_account_parent(&member_account_id, &parent_account_id)
        .map_err(|e| format!("Failed to set parent account: {}", e))?;
    drop(db_guard);
    emit_accounts_updated(&app_handle);
    Ok(())
}

#[tauri::command]
async fn remove_account_parent(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    member_account_id: String,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    db.remove_account_parent(&member_account_id)
        .map_err(|e| format!("Failed to remove parent account: {}", e))?;
    drop(db_guard);
    emit_accounts_updated(&app_handle);
    Ok(())
}

#[tauri::command]
async fn get_account_parent(
    state: State<'_, AppState>,
    member_account_id: String,
) -> Result<Option<sessions::Account>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    db.get_account_parent(&member_account_id)
        .map_err(|e| format!("Failed to get parent account: {}", e))
}

#[tauri::command]
async fn get_parent_account_members(
    state: State<'_, AppState>,
    parent_account_id: String,
) -> Result<Vec<sessions::Account>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;
    db.get_parent_account_members(&parent_account_id)
        .map_err(|e| format!("Failed to get parent account members: {}", e))
}

#[tauri::command]
async fn link_session_to_account(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    account_id: String,
) -> Result<(), String> {
    eprintln!(
        "[sync-debug] mutation=link_session_to_account source_window={} session_id={} account_id={}",
        window.label(),
        session_id,
        account_id
    );

    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let session_vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&session_vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        let account_vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&account_vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        if session_vault_id != account_vault_id {
            return Err("Session and account must belong to the same workspace".to_string());
        }

        db.link_session_to_account(&session_id, &account_id)
            .map_err(|e| format!("Failed to link session to account: {}", e))?;

        db.set_session_vault_id(&session_id, Some(&account_vault_id))
            .map_err(|e| format!("Failed to scope session to workspace: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast session update over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: session_with_cloud.account_id,
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so account/session views stay in sync
    emit_sessions_updated(&app_handle);
    emit_accounts_updated(&app_handle);

    Ok(())
}

#[tauri::command]
async fn unlink_session_from_account(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    eprintln!(
        "[sync-debug] mutation=unlink_session_from_account source_window={} session_id={}",
        window.label(),
        session_id
    );

    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let session_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let session = db
            .get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?;
        let vault_id = session
            .vault_id
            .ok_or_else(|| "Session is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Session is not in the active workspace".to_string());
        }

        db.unlink_session_from_account(&session_id)
            .map_err(|e| format!("Failed to unlink session from account: {}", e))?;

        db.get_session(&session_id)
            .map_err(|e| format!("Failed to get session: {}", e))?
    };

    // Broadcast session update over WebSocket
    let mutation = realtime::SyncMessage::Session(realtime::SessionMutation {
        action: realtime::MutationAction::Update,
        id: session_with_cloud.id.clone(),
        data: Some(realtime::SessionData {
            account_id: None, // Unlinked
            owner_email: session_with_cloud.owner_email.clone(),
            title: session_with_cloud.title,
            slug: None,
            created_at: session_with_cloud.created_at,
            ended_at: session_with_cloud.ended_at,
            total_duration: session_with_cloud.total_duration,
            metadata: session_with_cloud.metadata,
            calendar_event_id: session_with_cloud.calendar_event_id.clone(),
            calendar_event_status: session_with_cloud.calendar_event_status.clone(),
            calendar_event_summary: session_with_cloud.calendar_event_summary.clone(),
            calendar_event_start: session_with_cloud.calendar_event_start.clone(),
            calendar_event_end: session_with_cloud.calendar_event_end.clone(),
            meeting_class: session_with_cloud.meeting_class.clone(),
            vault_id: session_with_cloud
                .vault_id
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Session is not linked to a workspace".to_string())?,
            updated_at: session_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    // Notify all windows so account/session views stay in sync
    emit_sessions_updated(&app_handle);
    emit_accounts_updated(&app_handle);

    Ok(())
}

/// Check if a domain should be denied for auto-account creation
/// Filters out subdomains and known service/resource domains
fn is_domain_denied_for_auto_account(domain: &str) -> bool {
    // Specific subdomain patterns to deny
    let denied_subdomains = [
        "assistant.gong.io",
        "resource.calendar.google.com",
        "calendar.google.com",
        "meet.google.com",
        "docs.google.com",
        "drive.google.com",
        "mail.google.com",
    ];

    // Check exact matches first
    if denied_subdomains.contains(&domain) {
        return true;
    }

    // Common TLDs and their typical "primary" domain patterns
    // A domain with more than one subdomain level (e.g., foo.bar.com) is likely a subdomain
    let parts: Vec<&str> = domain.split('.').collect();

    // Handle common multi-part TLDs
    let is_multi_part_tld = matches!(
        parts.last().copied(),
        Some("io" | "co" | "ai" | "app" | "dev") // These are typically 2-part domains (company.io)
    ) && parts.len() > 2;

    let is_standard_tld_subdomain = matches!(
        parts.last().copied(),
        Some("com" | "org" | "net" | "edu" | "gov")
    ) && parts.len() > 2;

    // If it looks like a subdomain (more than 2 parts for standard TLDs, more than 2 for newer TLDs)
    if is_multi_part_tld || is_standard_tld_subdomain {
        // Check if the subdomain is a common service/resource prefix
        if let Some(first) = parts.first() {
            let service_prefixes = [
                "resource",
                "assistant",
                "calendar",
                "meet",
                "mail",
                "docs",
                "drive",
                "api",
                "app",
                "admin",
                "support",
                "help",
                "status",
                "blog",
                "www",
                "cdn",
                "static",
                "assets",
                "images",
                "media",
                "files",
                "download",
            ];
            if service_prefixes.contains(first) {
                return true;
            }
        }
    }

    false
}

/// Process upcoming calendar events for lookahead.
/// External meetings can auto-create accounts by attendee domain, then create
/// or link sessions against those accounts.
#[derive(Debug, Clone, serde::Serialize)]
struct AccountPeopleSyncRepairResult {
    people_count: i32,
    account_link_count: i32,
    session_link_count: i32,
}

#[tauri::command]
async fn repair_account_people_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    account_id: serde_json::Value,
) -> Result<AccountPeopleSyncRepairResult, String> {
    let account_id = normalize_entity_id_value(&account_id, "account")?;
    let owner_email = get_active_profile_email(&app);

    let (account_people, session_people) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        let account_people_id = resolve_account_people_id(db, &account_id)?;
        let local_account_id = account_people_id.clone();

        let account_people = db
            .list_account_people(&vault_id, &account_people_id)
            .map_err(|e| e.to_string())?;

        let mut session_people = Vec::new();
        for session in db
            .get_account_sessions(&local_account_id, owner_email.as_deref(), true)
            .map_err(|e| e.to_string())?
        {
            let session_cloud_id = session.id.as_str();
            if session.vault_id.as_deref() != Some(vault_id.as_str()) {
                continue;
            }
            session_people.extend(
                db.list_session_people(&vault_id, session_cloud_id)
                    .map_err(|e| e.to_string())?,
            );
        }

        (account_people, session_people)
    };

    let mut people_by_id =
        std::collections::BTreeMap::<String, sessions::AccountPersonRecord>::new();
    for record in &account_people {
        people_by_id
            .entry(record.person_id.clone())
            .or_insert_with(|| record.clone());
    }
    for record in &session_people {
        people_by_id
            .entry(record.person_id.clone())
            .or_insert_with(|| sessions::AccountPersonRecord {
                person_identity: None,
                id: record.person_id.clone(),
                vault_id: record.vault_id.clone(),
                account_id: account_id.clone(),
                person_id: record.person_id.clone(),
                canonical_email: record.canonical_email.clone(),
                person_name: record.person_name.clone(),
                person_title: record.person_title.clone(),
                is_internal: record.is_internal,
                internal_user_email: None,
                override_role: None,
                created_at: record.created_at,
                updated_at: record.updated_at,
            });
    }

    let mut people_count = 0;
    for record in people_by_id.values() {
        crate::realtime::send_mutation(
            &app,
            ida_sync::SyncMessage::Person(ida_sync::PersonMutation {
                action: ida_sync::MutationAction::Update,
                id: record.person_id.clone(),
                data: Some(ida_sync::PersonData {
                    person_identity: None,
                    vault_id: record.vault_id.clone(),
                    canonical_email: record.canonical_email.clone(),
                    name: record.person_name.clone(),
                    title: record.person_title.clone(),
                    is_internal: record.is_internal,
                    internal_user_email: record.internal_user_email.clone(),
                    created_at: record.created_at,
                    updated_at: record.updated_at,
                }),
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(chrono::Utc::now().timestamp()),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await
        .map_err(|e| e.to_string())?;
        people_count += 1;
    }

    let mut account_link_count = 0;
    for record in &account_people {
        crate::realtime::send_mutation(
            &app,
            ida_sync::SyncMessage::AccountPerson(ida_sync::AccountPersonMutation {
                action: ida_sync::MutationAction::Update,
                id: record.id.clone(),
                data: Some(ida_sync::AccountPersonData {
                    vault_id: record.vault_id.clone(),
                    account_id: record.account_id.clone(),
                    person_id: record.person_id.clone(),
                    override_role: record.override_role.clone(),
                    created_at: record.created_at,
                    updated_at: record.updated_at,
                }),
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(chrono::Utc::now().timestamp()),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await
        .map_err(|e| e.to_string())?;
        account_link_count += 1;
    }

    let mut session_link_count = 0;
    for record in &session_people {
        crate::realtime::send_mutation(
            &app,
            ida_sync::SyncMessage::SessionPerson(ida_sync::SessionPersonMutation {
                action: ida_sync::MutationAction::Update,
                id: record.id.clone(),
                data: Some(ida_sync::SessionPersonData {
                    vault_id: record.vault_id.clone(),
                    session_id: record.session_id.clone(),
                    person_id: record.person_id.clone(),
                    response_status: record.response_status.clone(),
                    is_self: record.is_self,
                    attendees_omitted: record.attendees_omitted,
                    source_event_id: record.source_event_id.clone(),
                    created_at: record.created_at,
                    updated_at: record.updated_at,
                }),
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(chrono::Utc::now().timestamp()),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await
        .map_err(|e| e.to_string())?;
        session_link_count += 1;
    }

    Ok(AccountPeopleSyncRepairResult {
        people_count,
        account_link_count,
        session_link_count,
    })
}

fn resolve_calendar_metrics_config_for_auto_link(
    state: &AppState,
    calendar_metrics_config: Option<CalendarMetricsConfigInput>,
) -> CalendarMetricsConfigInput {
    calendar_metrics_config
        .map(|mut config| {
            config.partner_domains = normalize_partner_domains(&config.partner_domains);
            config.ignored_domains = normalize_ignored_domains(&config.ignored_domains);
            config
        })
        .unwrap_or_else(|| {
            state
                .vault_manager
                .lock()
                .ok()
                .and_then(|manager_guard| {
                    manager_guard
                        .as_ref()
                        .and_then(|manager| manager.get_workspace_config().ok())
                })
                .map(|workspace| {
                    CalendarMetricsConfigInput::from_workspace_lookahead(
                        &workspace.calendar_lookahead_config,
                        &workspace.calendar_domain_rules,
                    )
                })
                .unwrap_or_else(CalendarMetricsConfigInput::default_for_auto_link)
        })
}

#[tauri::command]
async fn auto_link_calendar_events(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
    calendar_metrics_config: Option<CalendarMetricsConfigInput>,
    skip_local_hydration: Option<bool>,
    force_refresh: Option<bool>,
) -> Result<i32, String> {
    let calendar_metrics_config =
        resolve_calendar_metrics_config_for_auto_link(state.inner(), calendar_metrics_config);

    let response = post_server_calendar_sync_detailed(
        &handle,
        state.inner(),
        "auto-link",
        Some(&calendar_metrics_config),
        skip_local_hydration.unwrap_or(false),
        force_refresh.unwrap_or(false),
    )
    .await?;

    Ok(response.changed_session_count)
}

#[tauri::command]
async fn auto_link_calendar_events_detailed(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
    calendar_metrics_config: Option<CalendarMetricsConfigInput>,
    skip_local_hydration: Option<bool>,
    force_refresh: Option<bool>,
) -> Result<ServerCalendarSyncResponse, String> {
    let calendar_metrics_config =
        resolve_calendar_metrics_config_for_auto_link(state.inner(), calendar_metrics_config);

    post_server_calendar_sync_detailed(
        &handle,
        state.inner(),
        "auto-link",
        Some(&calendar_metrics_config),
        skip_local_hydration.unwrap_or(false),
        force_refresh.unwrap_or(false),
    )
    .await
}

fn classify_event_meeting_class(
    event: &oauth::CalendarEvent,
    owner_email: &str,
    internal_domains: &[String],
    partner_domains: &[String],
    ignored_domains: &[String],
) -> Option<MeetingClass> {
    if event.attendees_omitted && event.attendees.is_empty() {
        return None;
    }

    let owner_domain = email_domain_lower(owner_email)?;
    let mut saw_owner_or_tracked_domain = false;
    let mut saw_non_owner_domain = false;
    let mut saw_non_owner_tracked_domain = false;
    let mut non_owner_domains = Vec::<String>::new();

    for attendee in &event.attendees {
        let Some(domain) = email_domain_lower(&attendee.email) else {
            continue;
        };

        if is_domain_denied_for_auto_account(&domain) {
            continue;
        }

        if domain == owner_domain || domain_matches_partner_domains(&domain, internal_domains) {
            saw_owner_or_tracked_domain = true;
            continue;
        }

        saw_non_owner_domain = true;
        if domain_matches_ignored_domains(&domain, ignored_domains) {
            continue;
        }

        saw_owner_or_tracked_domain = true;
        saw_non_owner_tracked_domain = true;
        if !non_owner_domains.contains(&domain) {
            non_owner_domains.push(domain);
        }
    }

    if !saw_owner_or_tracked_domain {
        return None;
    }

    if non_owner_domains.is_empty() {
        if saw_non_owner_domain && !saw_non_owner_tracked_domain {
            return None;
        }
        return Some(MeetingClass::Internal);
    }

    if non_owner_domains
        .iter()
        .all(|domain| domain_matches_partner_domains(domain, partner_domains))
    {
        Some(MeetingClass::Partner)
    } else {
        Some(MeetingClass::External)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct CalendarMetricsConfigInput {
    #[serde(default = "calendar_metrics_default_true")]
    include_internal_meetings: bool,
    #[serde(default = "calendar_metrics_default_true")]
    include_partner_meetings: bool,
    #[serde(default = "calendar_metrics_default_true")]
    include_external_meetings: bool,
    #[serde(default)]
    include_unaccepted_internal_meetings: bool,
    #[serde(default)]
    include_unaccepted_partner_meetings: bool,
    #[serde(default)]
    include_unaccepted_external_meetings: bool,
    #[serde(default)]
    internal_domains: Vec<String>,
    #[serde(default)]
    partner_domains: Vec<String>,
    #[serde(default)]
    ignored_domains: Vec<String>,
}

fn calendar_metrics_default_true() -> bool {
    true
}

impl Default for CalendarMetricsConfigInput {
    fn default() -> Self {
        Self {
            include_internal_meetings: true,
            include_partner_meetings: true,
            include_external_meetings: true,
            include_unaccepted_internal_meetings: false,
            include_unaccepted_partner_meetings: false,
            include_unaccepted_external_meetings: false,
            internal_domains: Vec::new(),
            partner_domains: Vec::new(),
            ignored_domains: Vec::new(),
        }
    }
}

impl CalendarMetricsConfigInput {
    fn default_for_auto_link() -> Self {
        Self {
            include_internal_meetings: false,
            include_partner_meetings: true,
            include_external_meetings: true,
            // Preserve current lookahead behavior as default.
            include_unaccepted_internal_meetings: false,
            include_unaccepted_partner_meetings: true,
            include_unaccepted_external_meetings: true,
            internal_domains: Vec::new(),
            partner_domains: Vec::new(),
            ignored_domains: Vec::new(),
        }
    }

    fn from_workspace_lookahead(
        config: &crate::vaults::CalendarPreferenceConfig,
        domain_rules: &crate::vaults::CalendarDomainRules,
    ) -> Self {
        Self {
            include_internal_meetings: config.include_internal_meetings,
            include_partner_meetings: config.include_partner_meetings,
            include_external_meetings: config.include_external_meetings,
            include_unaccepted_internal_meetings: config.include_unaccepted_internal_meetings,
            include_unaccepted_partner_meetings: config.include_unaccepted_partner_meetings,
            include_unaccepted_external_meetings: config.include_unaccepted_external_meetings,
            internal_domains: normalize_partner_domains(&domain_rules.internal_domains),
            partner_domains: normalize_partner_domains(&domain_rules.partner_domains),
            ignored_domains: normalize_ignored_domains(&domain_rules.ignored_domains),
        }
    }
}

fn to_account_task_realtime_update(task: sessions::AccountTask) -> Option<realtime::SyncMessage> {
    let account_id = task.account_id.clone().unwrap_or_default();

    Some(realtime::SyncMessage::AccountTask(
        realtime::AccountTaskMutation {
            action: realtime::MutationAction::Update,
            id: task.id.clone(),
            data: Some(realtime::AccountTaskData {
                vault_id: String::new(),
                account_id,
                title: task.title,
                details: task.details,
                due_date: task.due_date,
                status: task.status,
                completed: task.completed,
                assignees: task.assignees,
                crdt_state: task.crdt_state,
                created_at: task.created_at,
                updated_at: task.updated_at,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        },
    ))
}

async fn sync_next_meeting_due_dates_after_calendar_sync(
    handle: &tauri::AppHandle,
    state: &AppState,
) -> Result<usize, String> {
    let mutations_to_send: Vec<realtime::SyncMessage> = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let changed_task_ids = db
            .sync_next_meeting_due_dates_for_account_tasks()
            .map_err(|e| format!("Failed to sync next-meeting task due dates: {}", e))?;

        if changed_task_ids.is_empty() {
            return Ok(0);
        }

        changed_task_ids
            .iter()
            .filter_map(|task_id| {
                db.get_account_task(task_id)
                    .ok()
                    .flatten()
                    .and_then(to_account_task_realtime_update)
            })
            .collect()
    };

    let changed_count = mutations_to_send.len();

    for mutation in mutations_to_send {
        let handle_clone = handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = realtime::send_mutation(&handle_clone, mutation).await;
        });
    }

    emit_unit_event_all_windows(handle, "account-tasks-updated");
    Ok(changed_count)
}

#[tauri::command]
async fn sync_calendar_event_times(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<i32, String> {
    match post_server_calendar_sync(
        &handle,
        state.inner(),
        "sync",
        None,
        force_refresh.unwrap_or(false),
    )
    .await
    {
        Ok(changed) => {
            if let Err(error) =
                sync_next_meeting_due_dates_after_calendar_sync(&handle, state.inner()).await
            {
                tracing::warn!(error = %error, "Failed to reconcile next-meeting task due dates");
            }
            Ok(changed)
        }
        Err(error) => Err(error),
    }
}

#[derive(Debug, Serialize)]
struct CalendarSyncNowResult {
    attempted: bool,
    changed_session_count: i32,
    skipped_reason: Option<String>,
    error: Option<String>,
    previous_last_delta_sync_at: Option<i64>,
    current_last_delta_sync_at: Option<i64>,
}

#[tauri::command]
async fn sync_calendar_event_times_detailed(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<CalendarSyncNowResult, String> {
    let Some(sync_state) = handle.try_state::<sync::SyncManagerState>() else {
        return Ok(CalendarSyncNowResult {
            attempted: false,
            changed_session_count: 0,
            skipped_reason: Some("Sync manager unavailable".to_string()),
            error: None,
            previous_last_delta_sync_at: None,
            current_last_delta_sync_at: None,
        });
    };

    if !sync_state
        .calendar_sync_enabled
        .load(std::sync::atomic::Ordering::Relaxed)
    {
        return Ok(CalendarSyncNowResult {
            attempted: false,
            changed_session_count: 0,
            skipped_reason: Some("Calendar sync is disabled".to_string()),
            error: None,
            previous_last_delta_sync_at: None,
            current_last_delta_sync_at: None,
        });
    }

    match post_server_calendar_sync(
        &handle,
        state.inner(),
        "sync",
        None,
        force_refresh.unwrap_or(false),
    )
    .await
    {
        Ok(changed_session_count) => {
            if let Err(error) =
                sync_next_meeting_due_dates_after_calendar_sync(&handle, state.inner()).await
            {
                tracing::warn!(error = %error, "Failed to reconcile next-meeting task due dates");
            }

            Ok(CalendarSyncNowResult {
                attempted: true,
                changed_session_count,
                skipped_reason: None,
                error: None,
                previous_last_delta_sync_at: None,
                current_last_delta_sync_at: Some(chrono::Utc::now().timestamp()),
            })
        }
        Err(error) => Ok(CalendarSyncNowResult {
            attempted: true,
            changed_session_count: 0,
            skipped_reason: None,
            error: Some(error),
            previous_last_delta_sync_at: None,
            current_last_delta_sync_at: None,
        }),
    }
}

#[tauri::command]
async fn refresh_upcoming_calendar_events(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<i32, String> {
    match post_server_calendar_sync(&handle, state.inner(), "sync", None, true).await {
        Ok(changed) => {
            if let Err(error) =
                sync_next_meeting_due_dates_after_calendar_sync(&handle, state.inner()).await
            {
                tracing::warn!(error = %error, "Failed to reconcile next-meeting task due dates");
            }
            Ok(changed)
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
async fn get_account_sessions(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    include_shared: Option<bool>,
) -> Result<Vec<sessions::Session>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    let owner_email = get_active_profile_email(&app_handle);
    let include_shared = include_shared.unwrap_or(false);

    db.get_account_sessions(&account_id, owner_email.as_deref(), include_shared)
        .map_err(|e| format!("Failed to get account sessions: {}", e))
}

// Account Notes Commands

#[tauri::command]
async fn save_account_note(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    title: Option<String>,
    content: String,
    note_id: Option<String>,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    tracing::info!(
        account_id,
        note_id = ?note_id,
        content_len = content.len(),
        "save_account_note called"
    );

    let note_id_for_action = note_id.clone();
    let (result_id, note, previous_content) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        let previous_content = note_id.as_deref().and_then(|id| {
            db.get_account_note(id)
                .ok()
                .flatten()
                .map(|note| note.content)
        });

        let id = db
            .save_account_note(&account_id, title, content.clone(), note_id.clone())
            .map_err(|e| format!("Failed to save account note: {}", e))?;

        let note = db
            .get_account_note(&id)
            .map_err(|e| format!("Failed to get account note: {}", e))?
            .ok_or_else(|| "Failed to load saved account note".to_string())?;

        (id, note, previous_content)
    };

    // Broadcast mutation over WebSocket
    let action = if note_id_for_action.is_some() {
        realtime::MutationAction::Update
    } else {
        realtime::MutationAction::Create
    };
    tracing::info!(
        action = ?action,
        id = %note.id,
        account_id = %note.account_id,
        updated_at = note.updated_at,
        "Sending account note mutation"
    );
    let mutation = realtime::SyncMessage::AccountNote(realtime::AccountNoteMutation {
        action,
        id: note.id.clone(),
        data: Some(realtime::AccountNoteData {
            account_id: note.account_id.clone(),
            title: note.title.clone(),
            content: note.content.clone(),
            crdt_state: note.crdt_state.clone(),
            created_at: note.created_at,
            updated_at: note.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    let removed_image_urls = compute_removed_note_image_urls(previous_content.as_deref(), &content);
    purge_unreferenced_note_images(
        &app_handle,
        &state,
        removed_image_urls,
        None,
        Some(result_id.clone()),
    )
    .await;

    // Notify all windows to refresh account note queries.
    emit_unit_event_all_windows(&app_handle, "account-notes-updated");

    // Emit event for UI to show "Saved" indicator.
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(result_id)
}

#[tauri::command]
async fn get_account_note(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Option<sessions::AccountNote>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    db.get_account_note(&account_id)
        .map_err(|e| format!("Failed to get account note: {}", e))
}

#[tauri::command]
async fn get_account_notes(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<sessions::AccountNote>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    db.get_account_notes(&account_id)
        .map_err(|e| format!("Failed to get account notes: {}", e))
}

fn normalize_due_date_input(value: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = value else {
        return Ok(None);
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    const NEXT_MEETING_SUFFIX: &str = "|next_meeting";

    let (date_part, is_next_meeting) =
        if let Some(prefix) = trimmed.strip_suffix(NEXT_MEETING_SUFFIX) {
            (prefix, true)
        } else {
            (trimmed, false)
        };

    chrono::NaiveDate::parse_from_str(date_part, "%Y-%m-%d")
        .map_err(|_| "Due date must use YYYY-MM-DD format".to_string())?;

    if is_next_meeting {
        Ok(Some(format!("{}{}", date_part, NEXT_MEETING_SUFFIX)))
    } else {
        Ok(Some(date_part.to_string()))
    }
}

fn normalize_task_status_input(value: Option<String>) -> Result<String, String> {
    let raw = value.unwrap_or_else(|| "todo".to_string());
    let normalized = raw.trim().to_lowercase();
    match normalized.as_str() {
        "backlog" | "todo" | "in_progress" | "done" | "canceled" => Ok(normalized),
        _ => Err("Invalid task status".to_string()),
    }
}

#[tauri::command]
async fn get_account_tasks(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<sessions::AccountTask>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    db.get_account_tasks(&account_id)
        .map_err(|e| format!("Failed to get account tasks: {}", e))
}

#[tauri::command]
async fn get_all_account_tasks(
    state: State<'_, AppState>,
) -> Result<Vec<sessions::AccountTaskWithAccount>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let mut tasks = db
        .get_all_account_tasks()
        .map_err(|e| format!("Failed to get account tasks: {}", e))?;

    if let Some(active_vault_ids) = get_active_workspace_vault_ids(&state) {
        tasks.retain(|task| {
            task.vault_id
                .as_ref()
                .map(|vault_id| active_vault_ids.contains(vault_id))
                .unwrap_or(false)
        });
    }

    Ok(tasks)
}

#[tauri::command]
async fn get_tasks_page(
    state: State<'_, AppState>,
    limit: Option<usize>,
    offset: Option<usize>,
    search_query: Option<String>,
    account_id: Option<String>,
    filter_option: Option<String>,
    sort_option: Option<String>,
    custom_order: Option<Vec<String>>,
) -> Result<sessions::TaskPageResult, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    if active_vault_ids.is_empty() {
        return Ok(sessions::TaskPageResult {
            tasks: Vec::new(),
            total_count: 0,
            has_more: false,
        });
    }

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let limit = limit.unwrap_or(100).clamp(1, 500);
    let offset = offset.unwrap_or(0);
    let active_vault_ids_vec: Vec<String> = active_vault_ids.into_iter().collect();

    db.get_tasks_page(
        &active_vault_ids_vec,
        search_query.as_deref(),
        account_id.as_deref(),
        filter_option.as_deref(),
        sort_option.as_deref(),
        custom_order.as_deref().unwrap_or(&[]),
        limit,
        offset,
    )
    .map_err(|e| format!("Failed to get tasks page: {}", e))
}

#[tauri::command]
async fn create_account_task(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
    title: String,
    details: Option<String>,
    due_date: Option<String>,
    status: Option<String>,
    assignees: Option<Vec<String>>,
) -> Result<String, String> {
    let active_vault_id = require_primary_active_workspace_vault_id(&state)?;
    let trimmed_title = title.trim();
    if trimmed_title.is_empty() {
        return Err("Task title cannot be empty".to_string());
    }

    let normalized_due_date = normalize_due_date_input(due_date)?;
    let normalized_account_id = account_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    let normalized_status = normalize_task_status_input(status)?;
    let normalized_assignees = assignees
        .unwrap_or_default()
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    let normalized_details = details.and_then(|value| {
        if value.trim().is_empty() {
            None
        } else {
            Some(value)
        }
    });

    let (id, task_with_cloud) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        if let Some(ref account_id) = normalized_account_id {
            ensure_account_in_active_workspace(&state, db, account_id)?;
        }

        let id = db
            .create_account_task(
                &active_vault_id,
                normalized_account_id.as_deref(),
                trimmed_title.to_string(),
                normalized_details,
                normalized_due_date,
                normalized_status,
                normalized_assignees,
            )
            .map_err(|e| format!("Failed to create account task: {}", e))?;

        let task_with_cloud = db
            .get_account_task(&id)
            .map_err(|e| format!("Failed to load account task: {}", e))?
            .ok_or_else(|| "Account task not found".to_string())?;

        (id, task_with_cloud)
    };

    {
        let account_cloud_id = task_with_cloud.account_id.clone().unwrap_or_default();
        let mutation = realtime::SyncMessage::AccountTask(realtime::AccountTaskMutation {
            action: realtime::MutationAction::Create,
            id: task_with_cloud.id.clone(),
            data: Some(realtime::AccountTaskData {
                vault_id: task_with_cloud.vault_id.clone().unwrap_or_default(),
                account_id: account_cloud_id,
                title: task_with_cloud.title.clone(),
                details: task_with_cloud.details.clone(),
                due_date: task_with_cloud.due_date.clone(),
                status: task_with_cloud.status.clone(),
                completed: task_with_cloud.completed,
                assignees: task_with_cloud.assignees.clone(),
                crdt_state: task_with_cloud.crdt_state.clone(),
                created_at: task_with_cloud.created_at,
                updated_at: task_with_cloud.updated_at,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        let app_handle_clone = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = realtime::send_mutation(&app_handle_clone, mutation).await;
        });
    }

    emit_unit_event_all_windows(&app_handle, "account-tasks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(id)
}

#[tauri::command]
async fn update_account_task(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    account_id: Option<String>,
    title: String,
    details: Option<String>,
    due_date: Option<String>,
    completed: bool,
    status: Option<String>,
) -> Result<(), String> {
    let trimmed_title = title.trim();

    let normalized_due_date = normalize_due_date_input(due_date)?;
    let normalized_account_id = account_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    let inferred_status =
        status.or_else(|| Some(if completed { "done" } else { "todo" }.to_string()));
    let normalized_status = normalize_task_status_input(inferred_status)?;
    let normalized_details = details.and_then(|value| {
        if value.trim().is_empty() {
            None
        } else {
            Some(value)
        }
    });

    let task_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing_task = db
            .get_account_task(&task_id)
            .map_err(|e| format!("Failed to load account task: {}", e))?
            .ok_or_else(|| "Task not found".to_string())?;

        ensure_task_in_active_workspace(&state, &existing_task)?;

        if let Some(existing_account_id) = existing_task
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            ensure_account_in_active_workspace(&state, db, existing_account_id)?;
        }
        if let Some(account_id) = normalized_account_id.as_deref() {
            ensure_account_in_active_workspace(&state, db, account_id)?;
        }

        // Keep text fields independent: allow description-only updates even
        // when the incoming title is empty by preserving the existing title.
        let resolved_title = if trimmed_title.is_empty() {
            existing_task.title.clone()
        } else {
            trimmed_title.to_string()
        };

        db.update_account_task(
            &task_id,
            normalized_account_id.as_deref(),
            resolved_title,
            normalized_details,
            normalized_due_date,
            normalized_status,
            completed,
        )
        .map_err(|e| format!("Failed to update account task: {}", e))?;

        db.get_account_task(&task_id)
            .map_err(|e| format!("Failed to load account task: {}", e))?
            .ok_or_else(|| "Account task not found".to_string())?
    };

    {
        let account_cloud_id = task_with_cloud.account_id.clone().unwrap_or_default();
        let mutation = realtime::SyncMessage::AccountTask(realtime::AccountTaskMutation {
            action: realtime::MutationAction::Update,
            id: task_with_cloud.id.clone(),
            data: Some(realtime::AccountTaskData {
                vault_id: task_with_cloud.vault_id.clone().unwrap_or_default(),
                account_id: account_cloud_id,
                title: task_with_cloud.title.clone(),
                details: task_with_cloud.details.clone(),
                due_date: task_with_cloud.due_date.clone(),
                status: task_with_cloud.status.clone(),
                completed: task_with_cloud.completed,
                assignees: task_with_cloud.assignees.clone(),
                crdt_state: task_with_cloud.crdt_state.clone(),
                created_at: task_with_cloud.created_at,
                updated_at: task_with_cloud.updated_at,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        let app_handle_clone = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = realtime::send_mutation(&app_handle_clone, mutation).await;
        });
    }

    emit_unit_event_all_windows(&app_handle, "account-tasks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn update_task_assignees(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    assignees: Vec<String>,
) -> Result<(), String> {
    let task_with_cloud = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing_task = db
            .get_account_task(&task_id)
            .map_err(|e| format!("Failed to get task: {}", e))?
            .ok_or_else(|| "Task not found".to_string())?;

        ensure_task_in_active_workspace(&state, &existing_task)?;

        if let Some(account_id) = existing_task
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            ensure_account_in_active_workspace(&state, db, account_id)?;
        }

        db.set_task_assignees(&task_id, assignees.clone())
            .map_err(|e| format!("Failed to update task assignees: {}", e))?;

        db.get_account_task(&task_id)
            .map_err(|e| format!("Failed to get task: {}", e))?
            .ok_or_else(|| "Task not found".to_string())?
    };

    {
        let account_cloud_id = task_with_cloud.account_id.clone().unwrap_or_default();
        let mutation = realtime::SyncMessage::AccountTask(realtime::AccountTaskMutation {
            action: realtime::MutationAction::Update,
            id: task_with_cloud.id.clone(),
            data: Some(realtime::AccountTaskData {
                vault_id: task_with_cloud.vault_id.clone().unwrap_or_default(),
                account_id: account_cloud_id,
                title: task_with_cloud.title.clone(),
                details: task_with_cloud.details.clone(),
                due_date: task_with_cloud.due_date.clone(),
                status: task_with_cloud.status.clone(),
                completed: task_with_cloud.completed,
                assignees: task_with_cloud.assignees.clone(),
                crdt_state: task_with_cloud.crdt_state.clone(),
                created_at: task_with_cloud.created_at,
                updated_at: task_with_cloud.updated_at,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: None,
            server_ts: None,
        });
        let app_handle_clone = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let _ = realtime::send_mutation(&app_handle_clone, mutation).await;
        });
    }

    emit_unit_event_all_windows(&app_handle, "account-tasks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn delete_account_task(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    task_id: String,
) -> Result<(), String> {
    let cloud_id = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing_task = db
            .get_account_task(&task_id)
            .map_err(|e| format!("Failed to load account task: {}", e))?
            .ok_or_else(|| "Task not found".to_string())?;

        ensure_task_in_active_workspace(&state, &existing_task)?;

        if let Some(account_id) = existing_task
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            ensure_account_in_active_workspace(&state, db, account_id)?;
        }

        db.delete_account_task(&task_id)
            .map_err(|e| format!("Failed to delete account task: {}", e))?;

        db.add_tombstone("account_task", &existing_task.id)
            .map_err(|e| format!("Failed to add tombstone: {}", e))?;

        existing_task.id
    };

    let mutation = realtime::SyncMessage::AccountTask(realtime::AccountTaskMutation {
        action: realtime::MutationAction::Delete,
        id: cloud_id,
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let app_handle_clone = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&app_handle_clone, mutation).await;
    });

    emit_unit_event_all_windows(&app_handle, "account-tasks-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

#[tauri::command]
async fn get_account_session_notes(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<sessions::SessionNoteWithSession>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    db.get_account_session_notes(&account_id)
        .map_err(|e| format!("Failed to get account session notes: {}", e))
}

#[tauri::command]
async fn delete_account_note(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    note_id: String,
) -> Result<(), String> {
    let (cloud_id, deleted_note_content) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing_note = db
            .get_account_note(&note_id)
            .map_err(|e| format!("Failed to get note: {}", e))?
            .ok_or_else(|| "Account note not found".to_string())?;
        let cloud_id = existing_note.id.clone();
        let note_content = existing_note.content;

        db.delete_account_note(&note_id)
            .map_err(|e| format!("Failed to delete account note: {}", e))?;

        // Record tombstone for sync
        db.add_tombstone("account_note", &cloud_id)
            .map_err(|e| format!("Failed to add tombstone: {}", e))?;

        (cloud_id, note_content)
    };

    // Broadcast mutation over WebSocket
    let mutation = realtime::SyncMessage::AccountNote(realtime::AccountNoteMutation {
        action: realtime::MutationAction::Delete,
        id: cloud_id,
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tokio::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    let removed_image_urls = extract_uploaded_note_image_urls(&deleted_note_content);
    purge_unreferenced_note_images(&app_handle, &state, removed_image_urls, None, Some(note_id))
        .await;

    // Notify all windows to refresh account note queries.
    emit_unit_event_all_windows(&app_handle, "account-notes-updated");
    emit_unit_event_all_windows(&app_handle, "data-saved");

    Ok(())
}

// Account Comments Commands

#[tauri::command]
async fn get_account_comments(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<sessions::AccountComment>, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;

    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    let account = db
        .get_account(&account_id)
        .map_err(|e| format!("Failed to get account: {}", e))?;
    let vault_id = account
        .vault_id
        .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
    if !active_vault_ids.contains(&vault_id) {
        return Err("Account is not in the active workspace".to_string());
    }

    db.get_account_comments(&account_id)
        .map_err(|e| format!("Failed to get account comments: {}", e))
}

#[tauri::command]
async fn get_recent_account_comments(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<sessions::AccountComment>, String> {
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_recent_account_comments(&active_vault_ids, normalize_home_activity_limit(limit))
        .map_err(|e| format!("Failed to get recent account comments: {}", e))
}

#[tauri::command]
async fn add_account_comment(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    parent_id: Option<String>,
    content: String,
) -> Result<String, String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("Comment cannot be empty".to_string());
    }

    let author_email = get_active_profile_email(&app_handle);

    let (comment_id, comment_with_cloud) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        let comment_id = db
            .add_account_comment(
                &account_id,
                parent_id.as_deref(),
                author_email,
                trimmed.to_string(),
            )
            .map_err(|e| format!("Failed to add account comment: {}", e))?;

        let comment_with_cloud = db
            .get_account_comment(&comment_id)
            .map_err(|e| format!("Failed to get account comment: {}", e))?
            .ok_or_else(|| "Account comment not found".to_string())?;

        (comment_id, comment_with_cloud)
    };

    let mutation = realtime::SyncMessage::AccountComment(realtime::AccountCommentMutation {
        action: realtime::MutationAction::Create,
        id: comment_with_cloud.id.clone(),
        data: Some(realtime::AccountCommentData {
            account_id: comment_with_cloud.account_id.clone(),
            parent_id: comment_with_cloud.parent_id.clone(),
            author_email: comment_with_cloud.author_email.clone(),
            content: comment_with_cloud.content.clone(),
            created_at: comment_with_cloud.created_at,
            updated_at: comment_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_event_all_windows(&app_handle, "account-comments-updated", account_id);
    Ok(comment_id)
}

#[tauri::command]
async fn update_account_comment(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    comment_id: String,
    content: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("Comment cannot be empty".to_string());
    }

    let active_email = get_active_profile_email(&app_handle).map(|e| e.to_lowercase());

    let (account_id, comment_with_cloud) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing = db
            .get_account_comment(&comment_id)
            .map_err(|e| format!("Failed to get comment: {}", e))?
            .ok_or_else(|| "Comment not found".to_string())?;

        if let (Some(active), Some(author)) =
            (active_email.as_deref(), existing.author_email.as_deref())
        {
            if active != author.to_lowercase() {
                return Err("You can only edit your own comments".to_string());
            }
        }

        let account = db
            .get_account(&existing.account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        db.update_account_comment(&comment_id, trimmed.to_string())
            .map_err(|e| format!("Failed to update comment: {}", e))?;

        let comment_with_cloud = db
            .get_account_comment(&comment_id)
            .map_err(|e| format!("Failed to get account comment: {}", e))?
            .ok_or_else(|| "Account comment not found".to_string())?;

        (existing.account_id, comment_with_cloud)
    };

    let mutation = realtime::SyncMessage::AccountComment(realtime::AccountCommentMutation {
        action: realtime::MutationAction::Update,
        id: comment_with_cloud.id.clone(),
        data: Some(realtime::AccountCommentData {
            account_id: comment_with_cloud.account_id.clone(),
            parent_id: comment_with_cloud.parent_id.clone(),
            author_email: comment_with_cloud.author_email.clone(),
            content: comment_with_cloud.content.clone(),
            created_at: comment_with_cloud.created_at,
            updated_at: comment_with_cloud.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_event_all_windows(&app_handle, "account-comments-updated", account_id);
    Ok(())
}

#[tauri::command]
async fn delete_account_comment(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    comment_id: String,
) -> Result<(), String> {
    let active_vault_ids = require_active_workspace_vault_ids(&state)?;
    let active_email = get_active_profile_email(&app_handle).map(|e| e.to_lowercase());

    let (account_id, cloud_id) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let existing = db
            .get_account_comment(&comment_id)
            .map_err(|e| format!("Failed to get comment: {}", e))?
            .ok_or_else(|| "Comment not found".to_string())?;

        if let (Some(active), Some(author)) =
            (active_email.as_deref(), existing.author_email.as_deref())
        {
            if active != author.to_lowercase() {
                return Err("You can only delete your own comments".to_string());
            }
        }

        let account = db
            .get_account(&existing.account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;
        let vault_id = account
            .vault_id
            .ok_or_else(|| "Account is not linked to a workspace".to_string())?;
        if !active_vault_ids.contains(&vault_id) {
            return Err("Account is not in the active workspace".to_string());
        }

        db.delete_account_comment(&comment_id)
            .map_err(|e| format!("Failed to delete comment: {}", e))?;

        db.add_tombstone("account_comment", &existing.id)
            .map_err(|e| format!("Failed to add tombstone: {}", e))?;

        (existing.account_id, existing.id)
    };

    let mutation = realtime::SyncMessage::AccountComment(realtime::AccountCommentMutation {
        action: realtime::MutationAction::Delete,
        id: cloud_id,
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle, mutation).await;
    });

    emit_event_all_windows(&app_handle, "account-comments-updated", account_id);
    Ok(())
}

/// Export markdown content to a file
#[tauri::command]
async fn export_markdown_to_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| format!("Failed to write markdown file: {}", e))
}

fn sanitize_download_file_name(file_name: &str) -> String {
    let trimmed = file_name.trim();
    let base = if trimmed.is_empty() {
        "note-image.png"
    } else {
        trimmed
    };

    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            _ => c,
        })
        .collect();

    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "note-image.png".to_string()
    } else {
        collapsed
    }
}

fn unique_download_path(base_dir: &Path, file_name: &str) -> PathBuf {
    let candidate = base_dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }

    let stem = candidate
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("note-image");
    let ext = candidate
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();

    for i in 1..=9_999 {
        let next = base_dir.join(format!("{stem} ({i}){ext}"));
        if !next.exists() {
            return next;
        }
    }

    base_dir.join(format!("{stem}-{}{}", uuid::Uuid::new_v4(), ext))
}

fn decode_data_url_payload(data_url: &str) -> Result<Vec<u8>, String> {
    let comma_idx = data_url
        .find(',')
        .ok_or_else(|| "Invalid image data URL".to_string())?;

    let (meta, payload_with_comma) = data_url.split_at(comma_idx);
    let payload = &payload_with_comma[1..];

    if meta.to_ascii_lowercase().contains(";base64") {
        return base64::engine::general_purpose::STANDARD
            .decode(payload)
            .map_err(|e| format!("Failed to decode image data URL: {e}"));
    }

    Ok(payload.as_bytes().to_vec())
}

#[tauri::command]
async fn save_image_to_downloads(
    app_handle: AppHandle,
    file_name: String,
    data_url: Option<String>,
    source_url: Option<String>,
) -> Result<String, String> {
    let downloads_dir = app_handle
        .path()
        .download_dir()
        .map_err(|e| format!("Failed to resolve Downloads directory: {e}"))?;

    let safe_name = sanitize_download_file_name(&file_name);
    let output_path = unique_download_path(&downloads_dir, &safe_name);

    let bytes = if let Some(data_url) = data_url {
        decode_data_url_payload(&data_url)?
    } else if let Some(source_url) = source_url {
        let response = reqwest::Client::new()
            .get(&source_url)
            .send()
            .await
            .map_err(|e| format!("Failed to fetch image: {e}"))?;

        if !response.status().is_success() {
            return Err(format!(
                "Image request failed with status {}",
                response.status()
            ));
        }

        response
            .bytes()
            .await
            .map_err(|e| format!("Failed to read image response: {e}"))?
            .to_vec()
    } else {
        return Err("No image content was provided".to_string());
    };

    std::fs::write(&output_path, bytes)
        .map_err(|e| format!("Failed to save image to Downloads: {e}"))?;

    Ok(output_path.to_string_lossy().to_string())
}

// =============================================================================
// Pinned Resources Commands
// =============================================================================

#[tauri::command]
async fn save_pinned_resource(
    state: State<'_, AppState>,
    id: String,
    session_id: String,
    resource_type: String,
    title: String,
    content: String,
    url: Option<String>,
) -> Result<(), String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.save_pinned_resource(
        &id,
        &session_id,
        &resource_type,
        &title,
        &content,
        url.as_deref(),
    )
    .map_err(|e| format!("Failed to save pinned resource: {}", e))
}

#[tauri::command]
async fn get_session_pinned_resources(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<sessions::PinnedResource>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_session_pinned_resources(&session_id)
        .map_err(|e| format!("Failed to get session pinned resources: {}", e))
}

#[tauri::command]
async fn get_session_pinned_resources_for_sessions(
    state: State<'_, AppState>,
    session_ids: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<sessions::SessionPinnedResourceTimelineRecord>, String> {
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_session_pinned_resources_for_sessions(
        &session_ids,
        &active_vault_ids,
        normalize_home_activity_limit(limit),
    )
    .map_err(|e| format!("Failed to get session pinned resources: {}", e))
}

#[tauri::command]
async fn delete_pinned_resource(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.delete_pinned_resource(&id)
            .map_err(|e| format!("Failed to delete pinned resource: {}", e))?;
    }

    // Broadcast delete mutation over WebSocket
    let mutation = realtime::SyncMessage::PinnedResource(realtime::PinnedResourceMutation {
        action: realtime::MutationAction::Delete,
        id: id.clone(),
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&app_handle, mutation).await;
    });

    Ok(())
}

#[tauri::command]
async fn update_pinned_resource_title(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    id: String,
    title: String,
) -> Result<(), String> {
    let data = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.update_pinned_resource_title(&id, &title)
            .map_err(|e| format!("Failed to update pinned resource title: {}", e))?;

        db.get_pinned_resource_for_sync(&id)
            .map_err(|e| format!("Failed to get pinned resource: {}", e))?
    };

    // Broadcast update mutation over WebSocket
    let mutation = realtime::SyncMessage::PinnedResource(realtime::PinnedResourceMutation {
        action: realtime::MutationAction::Update,
        id: id.clone(),
        data: Some(data),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&app_handle, mutation).await;
    });

    Ok(())
}

#[tauri::command]
async fn get_account_pinned_resources(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<sessions::PinnedResourceWithSession>, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    ensure_account_in_active_workspace(&state, db, &account_id)?;

    db.get_account_pinned_resources(&account_id)
        .map_err(|e| format!("Failed to get account pinned resources: {}", e))
}

#[tauri::command]
async fn get_recent_account_pinned_resources(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<sessions::PinnedResourceWithSession>, String> {
    let active_vault_ids: Vec<String> = require_active_workspace_vault_ids(&state)?
        .into_iter()
        .collect();
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

    db.get_recent_account_pinned_resources(&active_vault_ids, normalize_home_activity_limit(limit))
        .map_err(|e| format!("Failed to get recent account pinned resources: {}", e))
}

fn truncate_for_markdown(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let mut chars = trimmed.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", truncated)
    } else {
        truncated
    }
}

fn build_account_pinned_notes_markdown_fallback(
    account_name: &str,
    pins: &[sessions::PinnedResourceWithSession],
) -> String {
    let mut markdown = format!(
        "## Pinned Resources — {}\n\nPinned links and notes for this account:\n",
        account_name.trim()
    );

    for pin in pins {
        let source = pin
            .calendar_event_summary
            .as_ref()
            .or(pin.session_title.as_ref())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| format!("Session: {}", s))
            .unwrap_or_else(|| "Account-level pin".to_string());

        let content_hint = truncate_for_markdown(&pin.content, 180);
        let detail = if content_hint.is_empty() {
            source
        } else {
            format!("{}. {}", source, content_hint)
        };

        if let Some(url) = pin.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            markdown.push_str(&format!("\n- [{}]({}) — {}", pin.title.trim(), url, detail));
        } else {
            markdown.push_str(&format!("\n- **{}** — {}", pin.title.trim(), detail));
        }
    }

    markdown
}

fn normalize_pinned_notes_markdown(markdown: &str) -> String {
    let mut text = markdown.trim().to_string();

    // Remove common assistant sign-offs we don't want in this export.
    let endings = [
        "\n\nBest,\nIda",
        "\n\nBest,\nIda.",
        "\n\nBest,\n\nIda",
        "\n\nBest,\n\nIda.",
    ];
    for ending in endings {
        if text.ends_with(ending) {
            text = text.trim_end_matches(ending).trim_end().to_string();
        }
    }

    // Normalize overly verbose context lead-ins.
    text = text.replace("- Context: ", "- ");
    text = text.replace("Context: This resource provides ", "");
    text = text.replace("Context: This resource is ", "");
    text = text.replace("Context: This resource contains ", "");
    text = text.replace("Context: This link provides ", "");
    text = text.replace("Context: This page provides ", "");
    text = text.replace("Context: This is ", "");

    // Merge split bullets if model emits them as two lines:
    // - Title
    //   - Detail
    // into:
    // - Title — Detail
    let lines: Vec<&str> = text.lines().collect();
    let mut merged_lines: Vec<String> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim_start();
        if trimmed.starts_with("- ") && i + 1 < lines.len() {
            let next = lines[i + 1];
            let next_trimmed = next.trim_start();
            let is_sub_bullet = (next.starts_with("  - ") || next.starts_with("    - "))
                && next_trimmed.starts_with("- ");
            if is_sub_bullet {
                let title = trimmed.trim_start_matches("- ").trim();
                let detail = next_trimmed.trim_start_matches("- ").trim();
                merged_lines.push(format!("- {} — {}", title, detail));
                i += 2;
                continue;
            }
        }

        merged_lines.push(line.to_string());
        i += 1;
    }

    merged_lines.join("\n")
}

#[tauri::command]
async fn generate_account_pinned_notes_markdown(
    state: State<'_, AppState>,
    account_id: String,
    account_name: String,
) -> Result<String, String> {
    let pins = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.get_account_pinned_resources(&account_id)
            .map_err(|e| format!("Failed to get account pinned resources: {}", e))?
    };

    if pins.is_empty() {
        return Err("No pinned resources available for this account".to_string());
    }

    #[derive(serde::Serialize)]
    struct PinContext {
        title: String,
        url: Option<String>,
        content: String,
        source: String,
        pinned_at_unix: i64,
    }

    #[derive(serde::Serialize)]
    struct ChatRequest {
        model: String,
        messages: Vec<chat::ChatMessage>,
        temperature: f32,
        max_tokens: u32,
    }

    #[derive(serde::Deserialize)]
    struct ChoiceMessage {
        content: String,
    }

    #[derive(serde::Deserialize)]
    struct Choice {
        message: ChoiceMessage,
    }

    #[derive(serde::Deserialize)]
    struct ChatResponse {
        choices: Vec<Choice>,
    }

    let pin_context: Vec<PinContext> = pins
        .iter()
        .map(|pin| PinContext {
            title: pin.title.clone(),
            url: pin.url.clone(),
            content: truncate_for_markdown(&pin.content, 280),
            source: pin
                .calendar_event_summary
                .as_ref()
                .or(pin.session_title.as_ref())
                .cloned()
                .unwrap_or_else(|| "Account-level pin".to_string()),
            pinned_at_unix: pin.timestamp,
        })
        .collect();

    let pins_json = serde_json::to_string_pretty(&pin_context)
        .map_err(|e| format!("Failed to serialize pinned resources: {}", e))?;

    let system_prompt = "You are an assistant preparing concise, professional email-ready markdown. Use only provided data. Do not invent details. Keep each item short and useful.";

    let user_prompt = format!(
        r#"Create markdown that can be pasted directly into an email.

Requirements:
- Title: \"Pinned Resources — {account_name}\"
- Add a one-line intro sentence.
- Include every pinned item exactly once, preserving order.
- For each item:
    - Use a single markdown bullet line.
  - If URL exists, link the title as [Title](URL).
    - Add one short descriptive phrase grounded in source/content (6-14 words, no fluff).
    - Format each item exactly as: "- [Title](URL) — short phrase" (or "- Title — short phrase" if no URL).
    - Do NOT use lead-ins like \"This resource\", \"This link\", or \"This page\".
- Keep it skimmable and professional.
- Do NOT include any signature or sign-off.

Pinned data (JSON):
{pins_json}

Return markdown only."#,
        account_name = account_name.trim(),
        pins_json = pins_json
    );

    let chat_model = chat::get_chat_model().await;
    let request = ChatRequest {
        model: chat_model.model_id().to_string(),
        messages: vec![
            chat::ChatMessage {
                role: "system".to_string(),
                content: system_prompt.to_string(),
            },
            chat::ChatMessage {
                role: "user".to_string(),
                content: user_prompt,
            },
        ],
        temperature: 0.35,
        max_tokens: 1200,
    };

    let response = match proxy::proxy_post_json(proxy::endpoints::GROQ_CHAT, &request, None).await {
        Ok(response) => response,
        Err(err) => {
            warn!(error = %err, "Falling back to local markdown for pinned resource export");
            let fallback = build_account_pinned_notes_markdown_fallback(account_name.trim(), &pins);
            return Ok(normalize_pinned_notes_markdown(&fallback));
        }
    };

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        warn!(status = %error_text, "Pinned resource markdown generation failed; using fallback");
        let fallback = build_account_pinned_notes_markdown_fallback(account_name.trim(), &pins);
        return Ok(normalize_pinned_notes_markdown(&fallback));
    }

    let chat_response: ChatResponse = match response.json().await {
        Ok(parsed) => parsed,
        Err(err) => {
            warn!(error = %err, "Failed to parse markdown response; using fallback");
            let fallback = build_account_pinned_notes_markdown_fallback(account_name.trim(), &pins);
            return Ok(normalize_pinned_notes_markdown(&fallback));
        }
    };

    let markdown = chat_response
        .choices
        .first()
        .map(|choice| choice.message.content.trim().to_string())
        .filter(|content| !content.is_empty())
        .unwrap_or_else(|| {
            build_account_pinned_notes_markdown_fallback(account_name.trim(), &pins)
        });

    let normalized = normalize_pinned_notes_markdown(&markdown);
    let missing_pin_url = pins
        .iter()
        .filter_map(|pin| {
            pin.url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
        })
        .find(|url| !normalized.contains(*url));

    if let Some(missing_url) = missing_pin_url {
        warn!(
            missing_url = %missing_url,
            "Generated pinned markdown omitted one or more URLs; using fallback"
        );
        let fallback = build_account_pinned_notes_markdown_fallback(account_name.trim(), &pins);
        return Ok(normalize_pinned_notes_markdown(&fallback));
    }

    Ok(normalized)
}

fn format_handoff_unix_timestamp(timestamp: i64) -> String {
    chrono::DateTime::from_timestamp(timestamp, 0)
        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn extract_plain_text_from_lexical_json(content: &str) -> String {
    fn extract_recursive(value: &serde_json::Value) -> String {
        match value {
            serde_json::Value::Object(obj) => {
                if obj.get("type").and_then(|t| t.as_str()) == Some("text") {
                    if let Some(text) = obj.get("text").and_then(|t| t.as_str()) {
                        return text.to_string();
                    }
                }

                if let Some(children) = obj.get("children").and_then(|c| c.as_array()) {
                    return children
                        .iter()
                        .map(extract_recursive)
                        .collect::<Vec<_>>()
                        .join(" ");
                }

                if let Some(root) = obj.get("root") {
                    return extract_recursive(root);
                }

                String::new()
            }
            _ => String::new(),
        }
    }

    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(parsed) => extract_recursive(&parsed)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
        Err(_) => content.trim().to_string(),
    }
}

fn markdown_or_placeholder(content: String, placeholder: &str) -> String {
    if content.trim().is_empty() {
        placeholder.to_string()
    } else {
        content
    }
}

fn parse_account_custom_properties(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Vec::new();
    };

    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };

    match parsed {
        serde_json::Value::Array(entries) => entries
            .into_iter()
            .filter_map(|entry| {
                let object = entry.as_object()?;
                let key = object.get("key").and_then(|value| value.as_str())?.trim();
                let value = object
                    .get("value")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .trim();
                if key.is_empty() && value.is_empty() {
                    None
                } else {
                    Some((key.to_string(), value.to_string()))
                }
            })
            .collect(),
        serde_json::Value::Object(map) => map
            .into_iter()
            .filter_map(|(key, value)| {
                let key = key.trim().to_string();
                let value = match value {
                    serde_json::Value::Null => String::new(),
                    serde_json::Value::String(text) => text,
                    other => other.to_string(),
                };
                if key.is_empty() && value.trim().is_empty() {
                    None
                } else {
                    Some((key, value.trim().to_string()))
                }
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn render_handoff_template(template: &str, replacements: &[(&str, String)]) -> String {
    let mut output = template.to_string();
    for (key, value) in replacements {
        let token = format!("{{{{{}}}}}", key);
        output = output.replace(&token, value);
    }
    output
}

fn is_handoff_heading(line: &str, heading: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('#') {
        return false;
    }
    trimmed
        .trim_start_matches('#')
        .trim()
        .eq_ignore_ascii_case(heading)
}

fn normalize_handoff_section_bullets(raw: &str, fallback: &str, max_bullets: usize) -> String {
    fn normalize_bullet_text(line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            return None;
        }

        if let Some(rest) = trimmed.strip_prefix("- ") {
            let value = rest.trim();
            return if value.is_empty() {
                None
            } else {
                Some(value.to_string())
            };
        }

        if let Some(rest) = trimmed.strip_prefix("* ") {
            let value = rest.trim();
            return if value.is_empty() {
                None
            } else {
                Some(value.to_string())
            };
        }

        // Allow numbered bullets from model output and normalize to markdown bullets.
        if let Some((prefix, rest)) = trimmed.split_once(". ") {
            if prefix.chars().all(|c| c.is_ascii_digit()) {
                let value = rest.trim();
                return if value.is_empty() {
                    None
                } else {
                    Some(value.to_string())
                };
            }
        }

        Some(trimmed.to_string())
    }

    let mut seen = std::collections::HashSet::new();
    let mut bullets = Vec::new();

    for line in raw.lines() {
        let Some(normalized) = normalize_bullet_text(line) else {
            continue;
        };
        let dedupe_key = normalized.to_ascii_lowercase();
        if !seen.insert(dedupe_key) {
            continue;
        }
        bullets.push(format!("- {}", normalized));
        if bullets.len() >= max_bullets {
            break;
        }
    }

    if bullets.is_empty() {
        fallback.to_string()
    } else {
        bullets.join("\n")
    }
}

fn normalize_handoff_ai_sections(
    raw: &str,
    summary_max_bullets: usize,
    next_steps_max_bullets: usize,
) -> (String, String) {
    enum Section {
        None,
        Summary,
        NextSteps,
    }

    let mut current = Section::None;
    let mut summary_lines: Vec<String> = Vec::new();
    let mut next_steps_lines: Vec<String> = Vec::new();

    for line in raw.lines() {
        if is_handoff_heading(line, "AI Executive Summary") {
            current = Section::Summary;
            continue;
        }
        if is_handoff_heading(line, "Suggested Next Steps") {
            current = Section::NextSteps;
            continue;
        }

        match current {
            Section::Summary => summary_lines.push(line.to_string()),
            Section::NextSteps => next_steps_lines.push(line.to_string()),
            Section::None => {}
        }
    }

    if summary_lines.is_empty() && next_steps_lines.is_empty() {
        summary_lines.extend(raw.lines().map(|line| line.to_string()));
    }

    let summary = normalize_handoff_section_bullets(
        &summary_lines.join("\n"),
        "- AI summary unavailable.",
        summary_max_bullets,
    );
    let next_steps = normalize_handoff_section_bullets(
        &next_steps_lines.join("\n"),
        "- Review account context manually.",
        next_steps_max_bullets,
    );

    (summary, next_steps)
}

fn template_has_heading(template: &str, heading: &str) -> bool {
    template
        .to_ascii_lowercase()
        .contains(&heading.to_ascii_lowercase())
}

#[tauri::command]
async fn generate_account_handoff_markdown(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<String, String> {
    let handoff_config = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        manager
            .get_workspace_config()
            .map_err(|e| e.to_string())?
            .account_handoff_config
    };

    let owner_email = get_active_profile_email(&app_handle);

    let (
        account,
        account_summary,
        sessions,
        account_notes,
        session_notes,
        pinned_resources,
        comments,
    ) = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        ensure_account_in_active_workspace(&state, db, &account_id)?;

        let account = db
            .get_account(&account_id)
            .map_err(|e| format!("Failed to get account: {}", e))?;

        let account_summary = db
            .get_all_accounts_with_stats()
            .map_err(|e| format!("Failed to get account stats: {}", e))?
            .into_iter()
            .find(|summary| summary.account.id == account_id);

        let sessions = db
            .get_account_sessions(&account_id, owner_email.as_deref(), false)
            .map_err(|e| format!("Failed to get account sessions: {}", e))?;

        let account_notes = db
            .get_account_notes(&account_id)
            .map_err(|e| format!("Failed to get account notes: {}", e))?;

        let session_notes = db
            .get_account_session_notes(&account_id)
            .map_err(|e| format!("Failed to get account session notes: {}", e))?;

        let pinned_resources = db
            .get_account_pinned_resources(&account_id)
            .map_err(|e| format!("Failed to get account pinned resources: {}", e))?;

        let comments = db
            .get_account_comments(&account_id)
            .map_err(|e| format!("Failed to get account comments: {}", e))?;

        (
            account,
            account_summary,
            sessions,
            account_notes,
            session_notes,
            pinned_resources,
            comments,
        )
    };

    let generated_at = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();

    let mut account_snapshot_lines = vec![format!("- Name: {}", account.name.trim())];
    account_snapshot_lines.push(format!(
        "- Domain: {}",
        account.domain.as_deref().unwrap_or("-")
    ));
    account_snapshot_lines.push(format!(
        "- Industry: {}",
        account.industry.as_deref().unwrap_or("-")
    ));
    account_snapshot_lines.push(format!(
        "- Stage: {}",
        account.stage.as_deref().unwrap_or("-")
    ));
    account_snapshot_lines.push(format!(
        "- Estimated deal size: {}",
        account
            .estimated_deal_size
            .map(|v| format!("${}", v))
            .unwrap_or_else(|| "-".to_string())
    ));
    account_snapshot_lines.push(format!(
        "- Assignees: {}",
        if account.assignees.is_empty() {
            "-".to_string()
        } else {
            account.assignees.join(", ")
        }
    ));
    let custom_properties = parse_account_custom_properties(account.custom_properties.as_deref());
    if !custom_properties.is_empty() {
        account_snapshot_lines.push("- Custom properties:".to_string());
        for (key, value) in &custom_properties {
            account_snapshot_lines.push(format!(
                "  - {}: {}",
                key,
                if value.is_empty() { "-" } else { value }
            ));
        }
    }
    if let Some(summary) = account_summary.as_ref() {
        account_snapshot_lines.push(format!("- Total sessions: {}", summary.session_count));
        if let Some(ts) = summary.last_session_at {
            account_snapshot_lines.push(format!(
                "- Last session: {}",
                format_handoff_unix_timestamp(ts)
            ));
        }
        if let Some(ts) = summary.next_session_at {
            account_snapshot_lines.push(format!(
                "- Next session: {}",
                format_handoff_unix_timestamp(ts)
            ));
        }
    }
    let account_snapshot = account_snapshot_lines.join("\n");

    let recent_sessions = sessions
        .iter()
        .take(handoff_config.max_recent_sessions as usize)
        .map(|session| {
            let title = session
                .calendar_event_summary
                .as_deref()
                .or(session.title.as_deref())
                .unwrap_or("Untitled");
            let duration = session
                .total_duration
                .map(|seconds| format!("{}m", seconds / 60))
                .unwrap_or_else(|| "-".to_string());
            format!(
                "- {} | {} | duration {}",
                format_handoff_unix_timestamp(session.created_at),
                title.trim(),
                duration
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let account_notes_markdown = account_notes
        .iter()
        .take(5)
        .map(|note| {
            let title = note.title.as_deref().unwrap_or("Account note");
            let body = extract_plain_text_from_lexical_json(&note.content);
            format!(
                "### {}\n\n{}",
                title.trim(),
                truncate_for_markdown(&body, 1000)
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n");

    let session_note_highlights = session_notes
        .iter()
        .take(handoff_config.max_session_notes as usize)
        .map(|note| {
            let title = note
                .calendar_event_summary
                .as_deref()
                .or(note.session_title.as_deref())
                .unwrap_or("Session");
            let body = extract_plain_text_from_lexical_json(&note.note_content);
            format!(
                "- {} ({}) — {}",
                title.trim(),
                format_handoff_unix_timestamp(note.session_created_at),
                truncate_for_markdown(&body, 280)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let pinned_resources_markdown = pinned_resources
        .iter()
        .take(handoff_config.max_pinned_resources as usize)
        .map(|pin| {
            let source = pin
                .calendar_event_summary
                .as_deref()
                .or(pin.session_title.as_deref())
                .unwrap_or("Account-level pin");
            let hint =
                truncate_for_markdown(&extract_plain_text_from_lexical_json(&pin.content), 220);
            if let Some(url) = pin.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                format!(
                    "- [{}]({}) — {}. {}",
                    pin.title.trim(),
                    url,
                    source.trim(),
                    hint
                )
            } else {
                format!("- {} — {}. {}", pin.title.trim(), source.trim(), hint)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");

    let comments_markdown = comments
        .iter()
        .take(handoff_config.max_comments as usize)
        .map(|comment| {
            let author = comment.author_email.as_deref().unwrap_or("unknown");
            let content = truncate_for_markdown(&comment.content, 280);
            format!(
                "- {} ({}) — {}",
                author,
                format_handoff_unix_timestamp(comment.updated_at),
                content
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let context_json = serde_json::json!({
        "account": {
            "name": account.name,
            "domain": account.domain,
            "industry": account.industry,
            "stage": account.stage,
            "estimated_deal_size": account.estimated_deal_size,
            "assignees": account.assignees,
            "custom_properties": custom_properties,
        },
        "stats": account_summary,
        "recent_sessions": sessions.iter().take(handoff_config.max_recent_sessions as usize).collect::<Vec<_>>(),
        "account_notes": account_notes.iter().take(5).collect::<Vec<_>>(),
        "session_notes": session_notes.iter().take(handoff_config.max_session_notes as usize).collect::<Vec<_>>(),
        "pinned_resources": pinned_resources
            .iter()
            .take(handoff_config.max_pinned_resources as usize)
            .collect::<Vec<_>>(),
        "comments": comments.iter().take(handoff_config.max_comments as usize).collect::<Vec<_>>(),
    });

    let sparse_account_context = account_notes.is_empty()
        && session_notes.is_empty()
        && pinned_resources.is_empty()
        && comments.is_empty();

    let (
        summary_bullet_range,
        next_steps_bullet_range,
        summary_max_bullets,
        next_steps_max_bullets,
    ) = if sparse_account_context {
        ("2-4", "2-4", 4, 4)
    } else {
        ("4-8", "4-8", 8, 8)
    };

    let default_summary_prompt = format!(
        "You are writing a sales account handoff brief.\n\
Return markdown with exactly two sections:\n\
## AI Executive Summary\n\
- {} bullets with key context, risks, blockers, and momentum.\n\
\n\
## Suggested Next Steps\n\
- {} concrete next actions with owner hints where possible.\n\
\n\
Rules:\n\
- Use only provided context.\n\
- Never invent dates, owners, meeting outcomes, or follow-up commitments.\n\
- Be specific and practical; avoid generic filler.\n\
- If data is missing, state that briefly and do not suggest reviewing artifacts that are absent.\n\
- Do not repeat section headers and do not include any sections beyond the two above.",
        summary_bullet_range, next_steps_bullet_range
    );

    let ai_sections = if handoff_config.include_ai_summary {
        #[derive(serde::Serialize)]
        struct ChatRequest {
            model: String,
            messages: Vec<chat::ChatMessage>,
            temperature: f32,
            max_tokens: u32,
        }

        #[derive(serde::Deserialize)]
        struct ChoiceMessage {
            content: String,
        }

        #[derive(serde::Deserialize)]
        struct Choice {
            message: ChoiceMessage,
        }

        #[derive(serde::Deserialize)]
        struct ChatResponse {
            choices: Vec<Choice>,
        }

        let mut summary_prompt = default_summary_prompt.clone();
        if !handoff_config.summary_prompt_addendum.trim().is_empty() {
            summary_prompt.push_str("\n\nAdditional user instructions:\n");
            summary_prompt.push_str(handoff_config.summary_prompt_addendum.trim());
        }

        let last_session_fact = account_summary
            .as_ref()
            .and_then(|summary| summary.last_session_at)
            .map(format_handoff_unix_timestamp)
            .unwrap_or_else(|| "unknown".to_string());
        let next_session_fact = account_summary
            .as_ref()
            .and_then(|summary| summary.next_session_at)
            .map(format_handoff_unix_timestamp)
            .unwrap_or_else(|| "none scheduled".to_string());

        let user_prompt = format!(
            "Generate the handoff AI sections for account '{}' from this JSON context:\n{}\n\nHard facts you must not contradict:\n- Last session: {}\n- Next session: {}\n- Total sessions: {}\n- Sparse context: {}\n\nReturn markdown only.",
            account.name,
            serde_json::to_string_pretty(&context_json)
                .map_err(|e| format!("Failed to serialize account handoff context: {}", e))?,
            last_session_fact,
            next_session_fact,
            account_summary.as_ref().map(|summary| summary.session_count).unwrap_or(0),
            sparse_account_context,
        );

        let chat_model = chat::get_chat_model().await;
        let request = ChatRequest {
            model: chat_model.model_id().to_string(),
            messages: vec![
                chat::ChatMessage {
                    role: "system".to_string(),
                    content: summary_prompt,
                },
                chat::ChatMessage {
                    role: "user".to_string(),
                    content: user_prompt,
                },
            ],
            temperature: 0.3,
            max_tokens: 1200,
        };

        match proxy::proxy_post_json(proxy::endpoints::GROQ_CHAT, &request, None).await {
            Ok(response) if response.status().is_success() => match response.json::<ChatResponse>().await {
                Ok(parsed) => parsed
                    .choices
                    .first()
                    .map(|choice| choice.message.content.trim().to_string())
                    .filter(|content| !content.is_empty())
                    .unwrap_or_else(|| "## AI Executive Summary\n- AI summary unavailable.\n\n## Suggested Next Steps\n- Review account context manually.".to_string()),
                Err(_) => {
                    "## AI Executive Summary\n- AI summary unavailable.\n\n## Suggested Next Steps\n- Review account context manually.".to_string()
                }
            },
            _ => "## AI Executive Summary\n- AI summary unavailable.\n\n## Suggested Next Steps\n- Review account context manually.".to_string(),
        }
    } else {
        "## AI Executive Summary\n- Disabled in workspace handoff settings.\n\n## Suggested Next Steps\n- No AI-suggested next steps generated.".to_string()
    };

    let (ai_summary_body, suggested_next_steps_body) =
        normalize_handoff_ai_sections(&ai_sections, summary_max_bullets, next_steps_max_bullets);

    let template = if handoff_config.markdown_template.trim().is_empty() {
        crate::vaults::AccountHandoffConfig::default().markdown_template
    } else {
        handoff_config.markdown_template.clone()
    };

    let ai_summary_section = if template_has_heading(&template, "AI Executive Summary") {
        ai_summary_body
    } else {
        format!("## AI Executive Summary\n{}", ai_summary_body)
    };

    let suggested_next_steps_section = if template_has_heading(&template, "Suggested Next Steps") {
        suggested_next_steps_body
    } else {
        format!("## Suggested Next Steps\n{}", suggested_next_steps_body)
    };

    let markdown = render_handoff_template(
        &template,
        &[
            ("account_name", account.name.clone()),
            ("generated_at", generated_at),
            (
                "account_snapshot",
                markdown_or_placeholder(account_snapshot, "- No account snapshot available."),
            ),
            (
                "ai_summary",
                markdown_or_placeholder(ai_summary_section, "- AI summary unavailable."),
            ),
            (
                "suggested_next_steps",
                markdown_or_placeholder(
                    suggested_next_steps_section,
                    "- No suggested next steps available.",
                ),
            ),
            (
                "recent_sessions",
                markdown_or_placeholder(recent_sessions, "- No sessions found for this account."),
            ),
            (
                "account_notes",
                markdown_or_placeholder(account_notes_markdown, "No account notes found."),
            ),
            (
                "session_note_highlights",
                markdown_or_placeholder(session_note_highlights, "- No session notes found."),
            ),
            (
                "pinned_resources",
                markdown_or_placeholder(pinned_resources_markdown, "- No pinned resources found."),
            ),
            (
                "team_comments",
                markdown_or_placeholder(comments_markdown, "- No team comments found."),
            ),
        ],
    );

    Ok(markdown.trim().to_string())
}

#[tauri::command]
async fn fetch_page_title(url: String) -> Result<String, String> {
    use scraper::{Html, Selector};

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent("Mozilla/5.0 (compatible; Ida/1.0)")
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch URL: {}", e))?;

    let html = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?;

    let document = Html::parse_document(&html);
    let title_selector = Selector::parse("title").unwrap();

    let title = document
        .select(&title_selector)
        .next()
        .map(|el| el.text().collect::<String>())
        .unwrap_or_else(|| "Untitled".to_string())
        .trim()
        .to_string();

    // Clean up common title suffixes
    let title = title
        .split(" | ")
        .next()
        .unwrap_or(&title)
        .split(" - ")
        .next()
        .unwrap_or(&title)
        .trim()
        .to_string();

    Ok(if title.is_empty() {
        "Untitled".to_string()
    } else {
        title
    })
}

#[tauri::command]
async fn save_account_pinned_resource(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    id: String,
    account_id: String,
    resource_type: String,
    title: String,
    content: String,
    url: Option<String>,
) -> Result<(), String> {
    let account_cloud_id = {
        let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        db.save_account_pinned_resource(
            &id,
            &account_id,
            &resource_type,
            &title,
            &content,
            url.as_deref(),
        )
        .map_err(|e| format!("Failed to save account pinned resource: {}", e))?;

        // Identity: account_id IS cloud_id
        Some(account_id.clone())
    };

    // Broadcast create mutation over WebSocket
    let mutation = realtime::SyncMessage::PinnedResource(realtime::PinnedResourceMutation {
        action: realtime::MutationAction::Create,
        id: id.clone(),
        data: Some(realtime::PinnedResourceData {
            session_id: None,
            account_id: account_cloud_id,
            resource_type,
            title,
            content,
            url,
            timestamp: chrono::Utc::now().timestamp(),
            updated_at: chrono::Utc::now().timestamp(),
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&app_handle, mutation).await;
    });

    Ok(())
}

// =============================================================================
// Profile Management Commands
// =============================================================================

#[derive(Clone, Debug, Serialize)]
struct ProfileAccount {
    email: String,
    name: String,
    picture: String,
    updated_at: i64,
    is_active: bool,
}

fn file_mtime_unix_seconds(path: &std::path::Path) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(duration.as_secs() as i64)
}

#[tauri::command]
fn list_profiles(app_handle: AppHandle) -> Result<Vec<ProfileAccount>, String> {
    let base_dir = resolve_base_app_data_dir(&app_handle)?;

    let active = profiles::load_active_profile(&base_dir);
    let active_email_lower = active
        .as_ref()
        .map(|p| p.email.trim().to_lowercase())
        .unwrap_or_default();

    let root = profiles::profiles_root(&base_dir);
    if !root.exists() {
        return Ok(Vec::new());
    }

    let mut accounts_by_email: std::collections::HashMap<String, ProfileAccount> =
        std::collections::HashMap::new();
    let entries = std::fs::read_dir(&root).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if !file_type.is_dir() {
            continue;
        }

        let dir = entry.path();
        let Some(session) = oauth::load_persisted_session(&dir) else {
            continue;
        };

        let session_path = dir.join("oauth_session.json");
        let updated_at = file_mtime_unix_seconds(&session_path)
            .or_else(|| Some(active.as_ref().map(|p| p.updated_at).unwrap_or(0)))
            .unwrap_or(0);

        let email = session.user_info.email.trim().to_string();
        if email.is_empty() {
            continue;
        }

        let email_lower = email.to_lowercase();
        let is_active = !active_email_lower.is_empty() && email_lower == active_email_lower;

        let candidate = ProfileAccount {
            email,
            name: session.user_info.name.clone(),
            picture: session.user_info.picture.clone(),
            updated_at,
            is_active,
        };

        match accounts_by_email.get(&email_lower) {
            None => {
                accounts_by_email.insert(email_lower, candidate);
            }
            Some(existing) => {
                // Prefer the active profile if either record is active. Otherwise,
                // keep the most recently updated session.
                let replace = match (existing.is_active, candidate.is_active) {
                    (false, true) => true,
                    (true, false) => false,
                    _ => candidate.updated_at > existing.updated_at,
                };
                if replace {
                    accounts_by_email.insert(email_lower, candidate);
                }
            }
        }
    }

    let mut accounts: Vec<ProfileAccount> = accounts_by_email.into_values().collect();

    // Sort: active first, then most recently updated
    accounts.sort_by(|a, b| match (a.is_active, b.is_active) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => b.updated_at.cmp(&a.updated_at),
    });

    Ok(accounts)
}

#[tauri::command]
fn get_active_profile(app_handle: AppHandle) -> Result<Option<profiles::ActiveProfile>, String> {
    let base_dir = resolve_base_app_data_dir(&app_handle)?;
    Ok(profiles::load_active_profile(&base_dir))
}

#[tauri::command]
fn switch_active_profile(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    email: String,
) -> Result<profiles::ActiveProfile, String> {
    let base_dir = resolve_base_app_data_dir(&app_handle)?;
    let profile = profiles::save_active_profile(&base_dir, &email).map_err(|e| e.to_string())?;
    let scoped_dir = profiles::resolve_active_profile_dir(&base_dir);
    let shared_workspace_dir = profiles::shared_workspace_dir(&base_dir);

    // Migrate legacy data from root to profile directory if needed
    match profiles::migrate_legacy_data_to_profile(&base_dir, &scoped_dir) {
        Ok(migrated) => {
            if migrated {
                tracing::info!("Successfully migrated legacy data to profile directory");
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, "Failed to migrate legacy data, continuing with existing profile data");
        }
    }

    profiles::ensure_shared_workspace_data(&base_dir, &scoped_dir).map_err(|e| e.to_string())?;

    initialize_profile_data(
        &app_handle,
        state.inner(),
        &shared_workspace_dir,
        &scoped_dir,
    )?;

    let restored_active_vault_id = profiles::load_last_active_vault(&scoped_dir);
    let next_active_vaults = if let Some(vault_id) = restored_active_vault_id {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        if manager.get_vault(&vault_id).is_ok() {
            vec![vaults::ActiveVault {
                vault_id,
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
            }]
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        manager
            .set_active_vaults(next_active_vaults.clone())
            .map_err(|e| e.to_string())?;
    }

    let active_vault_id = next_active_vaults
        .first()
        .map(|vault| vault.vault_id.clone());
    acronyms::set_active_vault(active_vault_id.clone());
    vocabulary::set_active_vault(active_vault_id.clone());
    app_handle
        .emit(
            "workspace-vault-changed",
            serde_json::json!({
                "active_vault_id": active_vault_id,
            }),
        )
        .ok();

    // Refresh tray menu (meetings section depends on the active profile's calendar auth).
    realtime::mark_identity_context_changed(&app_handle);
    refresh_tray_menu(app_handle.clone());
    app_handle.emit("profile-switched", &profile).ok();
    Ok(profile)
}

// =============================================================================
// Acronym Management Commands
// =============================================================================

#[tauri::command]
async fn get_acronyms(
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<acronyms::Acronyms, String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    Ok(acronyms::get_acronyms())
}

#[tauri::command]
async fn set_acronyms(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    acronyms_data: acronyms::Acronyms,
) -> Result<(), String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    acronyms::set_acronyms(acronyms_data);

    // Persist to disk
    if let Some(app_data_dir) = get_workspace_app_data_dir(&app_handle) {
        acronyms::persist_acronyms(&app_data_dir)
            .await
            .map_err(|e| format!("Failed to save acronyms: {}", e))?;
    }

    Ok(())
}

#[tauri::command]
async fn add_acronym(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    acronym: String,
    expansion: String,
) -> Result<(), String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    acronyms::add_acronym(acronym, expansion);

    // Persist to disk
    if let Some(app_data_dir) = get_workspace_app_data_dir(&app_handle) {
        acronyms::persist_acronyms(&app_data_dir)
            .await
            .map_err(|e| format!("Failed to save acronyms: {}", e))?;
    }

    Ok(())
}

#[tauri::command]
async fn remove_acronym(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    acronym: String,
) -> Result<(), String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    acronyms::remove_acronym(&acronym);

    // Persist to disk
    if let Some(app_data_dir) = get_workspace_app_data_dir(&app_handle) {
        acronyms::persist_acronyms(&app_data_dir)
            .await
            .map_err(|e| format!("Failed to save acronyms: {}", e))?;
    }

    Ok(())
}

// =============================================================================
// Custom Vocabulary Management Commands
// =============================================================================

#[tauri::command]
async fn get_custom_vocabulary(
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<vocabulary::CustomVocabulary, String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    Ok(vocabulary::get_vocabulary())
}

#[tauri::command]
async fn set_custom_vocabulary(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    vocab: vocabulary::CustomVocabulary,
) -> Result<(), String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    vocabulary::set_vocabulary(vocab);

    // Persist to disk
    if let Some(app_data_dir) = get_workspace_app_data_dir(&app_handle) {
        vocabulary::persist_vocabulary(&app_data_dir)
            .await
            .map_err(|e| format!("Failed to save vocabulary: {}", e))?;
    }

    transcription::update_assemblyai_keyterms_from_vocabulary().await;

    Ok(())
}

#[tauri::command]
async fn add_vocabulary_term(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    term: String,
) -> Result<(), String> {
    load_terms_for_active_vault(&app_handle, state.inner()).await;
    vocabulary::add_term(term);

    // Persist to disk
    if let Some(app_data_dir) = get_workspace_app_data_dir(&app_handle) {
        vocabulary::persist_vocabulary(&app_data_dir)
            .await
            .map_err(|e| format!("Failed to save vocabulary: {}", e))?;
    }

    transcription::update_assemblyai_keyterms_from_vocabulary().await;

    Ok(())
}

// ============================================================================
// Vault Commands
// ============================================================================

#[tauri::command]
fn list_vaults(state: State<'_, AppState>) -> Result<Vec<vaults::Vault>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.list_vaults().map_err(|e| e.to_string())
}

#[tauri::command]
async fn create_vault(
    app_handle: AppHandle,
    name: String,
    description: Option<String>,
    slug: Option<String>,
    state: State<'_, AppState>,
) -> Result<vaults::Vault, String> {
    if slug
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| value.eq_ignore_ascii_case("setup"))
    {
        return Err("That workspace URL is reserved".to_string());
    }

    // IMPORTANT: Don't hold the vault manager lock across a call to `set_active_vaults`,
    // since that command also locks the manager.
    let (created_vault, next_active_vaults) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let creator_domain = get_active_profile_email(&app_handle)
            .and_then(|email| email.split('@').nth(1).map(|d| d.to_lowercase()));

        let created_vault = manager
            .create_vault_with_creator_domain(
                &name,
                description.as_deref(),
                creator_domain.as_deref(),
            )
            .map_err(|e| e.to_string())?;

        // Ensure the newly created vault becomes the active vault.
        // Preserve existing active vault configs but move the new vault to the front.
        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        let mut next_active_vaults: Vec<vaults::ActiveVault> = workspace
            .active_vaults
            .into_iter()
            .filter(|v| v.vault_id != created_vault.id)
            .collect();
        next_active_vaults.insert(
            0,
            vaults::ActiveVault {
                vault_id: created_vault.id.clone(),
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
            },
        );
        for (idx, v) in next_active_vaults.iter_mut().enumerate() {
            v.priority = (idx + 1) as u32;
        }

        (created_vault, next_active_vaults)
    };

    // Register in cloud optimistically, but never block local create/activation on network.
    // This avoids long "Creating workspace" waits when sync endpoints are degraded.
    {
        let register_handle = app_handle.clone();
        let register_vault_id = created_vault.id.clone();
        let register_vault_name = created_vault.name.clone();
        let register_slug = slug.clone();
        let register_logo_url = created_vault.logo_url.clone();
        let register_org_id = created_vault.org_id.clone();

        tauri::async_runtime::spawn(async move {
            let access_token =
                match sync::CloudSyncClient::get_valid_access_token(&register_handle).await {
                    Ok(token) => token,
                    Err(error) => {
                        tracing::debug!(
                            vault_id = %register_vault_id,
                            error = %error,
                            "Skipping immediate vault register (no valid access token)"
                        );
                        return;
                    }
                };

            let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
            if let Err(error) = client
                .register_vault(
                    &access_token,
                    &register_vault_id,
                    &register_vault_name,
                    register_slug.as_deref(),
                    register_logo_url.as_deref(),
                    register_org_id.as_deref(),
                    None,
                    None,
                    None,
                )
                .await
            {
                tracing::warn!(
                    vault_id = %register_vault_id,
                    error = %error,
                    "Immediate vault register failed after local create"
                );
            }
        });
    }

    ensure_calendar_sync_build_default_for_bootstrap(&app_handle);

    // Apply activation using the canonical path so all side-effects run.
    set_active_vaults(app_handle.clone(), next_active_vaults, state)?;

    // Kick off an initial calendar sync for the newly created workspace.
    // This is best-effort and should never block vault creation UX.
    {
        let calendar_handle = app_handle.clone();
        let calendar_vault_id = created_vault.id.clone();
        tauri::async_runtime::spawn(async move {
            match auto_link_calendar_events(
                calendar_handle.clone(),
                calendar_handle.state::<AppState>(),
                None,
                None,
                None,
            )
            .await
            {
                Ok(linked_count) => {
                    tracing::info!(
                        vault_id = %calendar_vault_id,
                        linked_count,
                        "Initial calendar lookahead completed after new vault creation"
                    );
                }
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        vault_id = %calendar_vault_id,
                        "Initial calendar lookahead failed after new vault creation"
                    );
                }
            }
        });
    }

    Ok(created_vault)
}

#[tauri::command]
fn delete_vault(vault_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.delete_vault(&vault_id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn nuke_workspace(
    app_handle: AppHandle,
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    const SOFT_DELETE_RETENTION_DAYS: i64 = 60;

    purge_expired_soft_deleted_workspaces(&state, &app_handle)?;

    let vault = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|e| format!("Failed to access vault manager: {}", e))?;
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        manager.get_vault(&vault_id).map_err(|e| e.to_string())?
    };

    if let Some(org_id) = vault.org_id.clone() {
        let orgs = sync::get_sync_organizations(app_handle.clone()).await?;
        let can_admin_org = orgs.iter().any(|org| {
            let normalized_permission = org.permission.trim().to_ascii_lowercase();
            org.id == org_id
                && (normalized_permission == "admin" || normalized_permission == "owner")
        });

        if !can_admin_org {
            return Err("Admin permission is required to delete this workspace".to_string());
        }
    }

    // Server-authoritative soft delete for cloud-synced workspaces.
    // Local trash is an implementation detail; the tombstone must be synced first.
    if vault.org_id.is_some() {
        let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
            .await
            .map_err(|e| format!("Sign in required to delete shared workspaces: {}", e))?;
        let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
        client
            .soft_delete_vault(&access_token, &vault_id, None)
            .await
            .map_err(|e| format!("Failed to delete workspace in cloud: {}", e))?;
    }

    let next_active_vault_id = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|e| format!("Failed to access vault manager: {}", e))?;
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        manager
            .soft_delete_vault(&vault_id, SOFT_DELETE_RETENTION_DAYS)
            .map_err(|e| e.to_string())?;

        manager
            .get_workspace_config()
            .map_err(|e| e.to_string())?
            .active_vaults
            .first()
            .map(|vault| vault.vault_id.clone())
    };

    if let Ok(mut current) = state.current_session_id.lock() {
        *current = None;
    }

    let _ = app_handle.emit(
        "workspace-vault-changed",
        serde_json::json!({
            "active_vault_id": next_active_vault_id,
        }),
    );
    emit_sessions_updated(&app_handle);
    emit_unit_event_all_windows(&app_handle, "vaults-updated");
    emit_unit_event_all_windows(&app_handle, "sources-updated");

    Ok(())
}

#[tauri::command]
async fn restore_workspace(
    app_handle: AppHandle,
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    // Restore server-side tombstone first (authoritative).
    let access_token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|e| e.to_string())?;
    let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
    client
        .restore_vault(&access_token, &vault_id)
        .await
        .map_err(|e| e.to_string())?;

    // Best-effort local restore if the data exists in workspace_trash on this device.
    let local_restored = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|e| format!("Failed to access vault manager: {}", e))?;
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        manager
            .restore_soft_deleted_vault(&vault_id)
            .map_err(|e| e.to_string())?
    };

    let _ = app_handle.emit(
        "vaults-updated",
        serde_json::json!({ "local_restored": local_restored, "vault_id": vault_id }),
    );
    emit_unit_event_all_windows(&app_handle, "sources-updated");
    Ok(())
}

#[tauri::command]
fn update_vault(
    vault_id: String,
    updates: vaults::VaultUpdate,
    state: State<'_, AppState>,
    handle: tauri::AppHandle,
) -> Result<vaults::Vault, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let result = manager
        .update_vault(&vault_id, updates)
        .map_err(|e| e.to_string())?;

    // Emit event so UI can refresh sync status
    emit_unit_event_all_windows(&handle, "vaults-updated");

    let mutation = realtime::SyncMessage::Vault(realtime::VaultMutation {
        action: realtime::MutationAction::Update,
        id: result.id.clone(),
        data: Some(realtime::VaultData {
            name: result.name.clone(),
            org_id: result.org_id.clone(),
            logo_url: result.logo_url.clone(),
            account_stages: None,
            calendar_domain_rules: None,
            updated_at: result.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: None,
        server_ts: None,
    });
    let handle_clone = handle.clone();
    tauri::async_runtime::spawn(async move {
        let _ = realtime::send_mutation(&handle_clone, mutation).await;
    });

    let cloud_sync_handle = handle.clone();
    let cloud_sync_vault_id = result.id.clone();
    let cloud_sync_vault_name = result.name.clone();
    let cloud_sync_vault_org_id = result.org_id.clone();
    let cloud_sync_vault_logo_url = result.logo_url.clone();
    tauri::async_runtime::spawn(async move {
        let access_token =
            match sync::CloudSyncClient::get_valid_access_token(&cloud_sync_handle).await {
                Ok(token) => token,
                Err(error) => {
                    tracing::debug!(
                        vault_id = %cloud_sync_vault_id,
                        error = %error,
                        "Skipping immediate vault metadata cloud sync: no valid access token"
                    );
                    return;
                }
            };

        let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
        if let Err(error) = client
            .register_vault(
                &access_token,
                &cloud_sync_vault_id,
                &cloud_sync_vault_name,
                None,
                cloud_sync_vault_logo_url.as_deref(),
                cloud_sync_vault_org_id.as_deref(),
                None,
                None,
                None,
            )
            .await
        {
            tracing::warn!(
                vault_id = %cloud_sync_vault_id,
                error = %error,
                "Immediate vault metadata cloud sync failed after local update"
            );
        }
    });

    Ok(result)
}

#[tauri::command]
fn get_vault(vault_id: String, state: State<'_, AppState>) -> Result<vaults::Vault, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.get_vault(&vault_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_workspace_config(state: State<'_, AppState>) -> Result<vaults::WorkspaceConfig, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.get_workspace_config().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_workspace_fiscal_year_config(
    app_handle: AppHandle,
    fiscal_year_config: vaults::FiscalYearConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (active_vault_id, active_vault_name, active_vault_logo_url, active_vault_org_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        manager
            .update_fiscal_year_config(fiscal_year_config.clone())
            .map_err(|e| e.to_string())?;

        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        if let Some(active_vault_id) = workspace.active_vaults.first().map(|v| v.vault_id.clone()) {
            if let Ok(vault) = manager.get_vault(&active_vault_id) {
                (
                    Some(active_vault_id),
                    Some(vault.name),
                    vault.logo_url,
                    vault.org_id,
                )
            } else {
                (None, None, None, None)
            }
        } else {
            (None, None, None, None)
        }
    };

    if let (Some(vault_id), Some(vault_name)) = (active_vault_id, active_vault_name) {
        let app_handle_for_sync = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let access_token =
                match sync::CloudSyncClient::get_valid_access_token(&app_handle_for_sync).await {
                    Ok(token) => token,
                    Err(_) => return,
                };

            let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
            let _ = client
                .register_vault(
                    &access_token,
                    &vault_id,
                    &vault_name,
                    None,
                    active_vault_logo_url.as_deref(),
                    active_vault_org_id.as_deref(),
                    Some(&fiscal_year_config),
                    None,
                    None,
                )
                .await;
        });
    }

    Ok(())
}

#[tauri::command]
fn set_workspace_home_coming_up_limit(
    app_handle: AppHandle,
    home_coming_up_limit: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_home_coming_up_limit(home_coming_up_limit)
        .map_err(|e| e.to_string())?;

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_mcp_servers(
    app_handle: AppHandle,
    mcp_servers: std::collections::HashMap<String, vaults::McpServerConfig>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    for (name, cfg) in mcp_servers.iter() {
        eprintln!(
            "[MCP SAVE] server={} has_bearer_token={} url={}",
            name,
            cfg.bearer_token
                .as_deref()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false),
            cfg.url
        );
    }

    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_mcp_servers(mcp_servers)
        .map_err(|e| e.to_string())?;

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_account_stages(
    app_handle: AppHandle,
    account_stages: Vec<crate::vaults::StageConfig>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (
        active_vault_id,
        active_vault_name,
        active_vault_logo_url,
        active_vault_org_id,
        normalized_account_stages,
    ) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        manager
            .update_account_stages(account_stages.clone())
            .map_err(|e| e.to_string())?;

        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        if let Some(active_vault_id) = workspace.active_vaults.first().map(|v| v.vault_id.clone()) {
            if let Ok(vault) = manager.get_vault(&active_vault_id) {
                (
                    Some(active_vault_id),
                    Some(vault.name),
                    vault.logo_url,
                    vault.org_id,
                    workspace.account_stages,
                )
            } else {
                (None, None, None, None, workspace.account_stages)
            }
        } else {
            (None, None, None, None, workspace.account_stages)
        }
    };

    if let (Some(vault_id), Some(vault_name)) = (active_vault_id, active_vault_name) {
        let app_handle_for_sync = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let access_token =
                match sync::CloudSyncClient::get_valid_access_token(&app_handle_for_sync).await {
                    Ok(token) => token,
                    Err(_) => return,
                };

            let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
            let _ = client
                .register_vault(
                    &access_token,
                    &vault_id,
                    &vault_name,
                    None,
                    active_vault_logo_url.as_deref(),
                    active_vault_org_id.as_deref(),
                    None,
                    Some(&normalized_account_stages),
                    None,
                )
                .await;
        });
    }

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_calendar_domain_rules(
    app_handle: AppHandle,
    calendar_domain_rules: crate::vaults::CalendarDomainRules,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut normalized_calendar_domain_rules = calendar_domain_rules;
    normalized_calendar_domain_rules.internal_domains =
        normalize_partner_domains(&normalized_calendar_domain_rules.internal_domains);
    normalized_calendar_domain_rules.partner_domains =
        normalize_partner_domains(&normalized_calendar_domain_rules.partner_domains);
    normalized_calendar_domain_rules.ignored_domains =
        normalize_ignored_domains(&normalized_calendar_domain_rules.ignored_domains);

    let (
        active_vault_id,
        active_vault_name,
        active_vault_logo_url,
        active_vault_org_id,
        rules_for_sync,
    ) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        manager
            .update_calendar_domain_rules(normalized_calendar_domain_rules.clone())
            .map_err(|e| e.to_string())?;

        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        if let Some(active_vault_id) = workspace.active_vaults.first().map(|v| v.vault_id.clone()) {
            if let Ok(vault) = manager.get_vault(&active_vault_id) {
                (
                    Some(active_vault_id),
                    Some(vault.name),
                    vault.logo_url,
                    vault.org_id,
                    workspace.calendar_domain_rules,
                )
            } else {
                (None, None, None, None, workspace.calendar_domain_rules)
            }
        } else {
            (None, None, None, None, workspace.calendar_domain_rules)
        }
    };

    if let (Some(vault_id), Some(vault_name)) = (active_vault_id, active_vault_name) {
        let app_handle_for_sync = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            let access_token =
                match sync::CloudSyncClient::get_valid_access_token(&app_handle_for_sync).await {
                    Ok(token) => token,
                    Err(_) => return,
                };

            let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
            let _ = client
                .register_vault(
                    &access_token,
                    &vault_id,
                    &vault_name,
                    None,
                    active_vault_logo_url.as_deref(),
                    active_vault_org_id.as_deref(),
                    None,
                    None,
                    Some(&rules_for_sync),
                )
                .await;
        });
    }

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_account_handoff_config(
    app_handle: AppHandle,
    account_handoff_config: crate::vaults::AccountHandoffConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_account_handoff_config(account_handoff_config)
        .map_err(|e| e.to_string())?;

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_calendar_metrics_config(
    app_handle: AppHandle,
    calendar_metrics_config: crate::vaults::CalendarPreferenceConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_calendar_metrics_config(calendar_metrics_config)
        .map_err(|e| e.to_string())?;

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[tauri::command]
fn set_workspace_calendar_lookahead_config(
    app_handle: AppHandle,
    calendar_lookahead_config: crate::vaults::CalendarPreferenceConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_calendar_lookahead_config(calendar_lookahead_config)
        .map_err(|e| e.to_string())?;

    emit_unit_event_all_windows(&app_handle, "workspace-config-updated");
    Ok(())
}

#[derive(Debug, serde::Serialize)]
struct McpServerTestResult {
    server_name: String,
    url: String,
    ok: bool,
    tool_count: usize,
    error: Option<String>,
}

#[derive(Debug, serde::Serialize)]
struct McpDiscoveredTool {
    name: String,
    description: Option<String>,
    input_schema: Option<serde_json::Value>,
}

#[derive(Debug, serde::Serialize)]
struct McpServerToolsResult {
    server_name: String,
    url: String,
    ok: bool,
    tools: Vec<McpDiscoveredTool>,
    error: Option<String>,
}

#[tauri::command]
async fn test_workspace_mcp_servers(
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<Vec<McpServerTestResult>, String> {
    fn parse_mcp_json_response(body_text: &str) -> Result<serde_json::Value, String> {
        let trimmed = body_text.trim();
        if trimmed.is_empty() {
            return Err("empty response body".to_string());
        }

        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return Ok(parsed);
        }

        // Some gateways stream SSE frames with `data: {...}` lines.
        for line in trimmed.lines().rev() {
            let candidate = line.trim();
            if !candidate.starts_with("data:") {
                continue;
            }

            let payload = candidate.trim_start_matches("data:").trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }

            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(payload) {
                return Ok(parsed);
            }
        }

        Err("response was not valid JSON-RPC".to_string())
    }

    fn extract_tools_array(value: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
        value
            .get("result")
            .and_then(|v| v.get("tools"))
            .and_then(|v| v.as_array())
            .or_else(|| value.get("tools").and_then(|v| v.as_array()))
    }

    fn normalize_bearer_token(token: Option<&str>) -> Option<String> {
        let raw = token?.trim();
        if raw.is_empty() {
            return None;
        }

        let normalized = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .unwrap_or(raw)
            .trim();

        if normalized.is_empty() {
            None
        } else {
            Some(normalized.to_string())
        }
    }

    async fn fetch_mcp_token_from_token_server(
        client: &reqwest::Client,
        token_server_url: &str,
        api_token: Option<&str>,
        user_oauth_token: Option<&str>,
    ) -> Result<String, String> {
        let token_server_url = token_server_url.trim();
        if token_server_url.is_empty() {
            return Err("token server URL is empty".to_string());
        }

        let normalized_user_token = normalize_bearer_token(user_oauth_token);
        let normalized_api_token = normalize_bearer_token(api_token);

        let mut request = client
            .post(token_server_url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");

        if let Some(ref user_token) = normalized_user_token {
            request = request.bearer_auth(user_token);
        }

        if let Some(ref api_token_value) = normalized_api_token {
            request = request
                .header("x-api-token", api_token_value)
                .header("X-API-Token", api_token_value);
        }

        let request_body = serde_json::json!({
            "access_token": normalized_user_token,
            "token": normalized_user_token,
            "api_token": normalized_api_token,
        });

        let response = request
            .json(&request_body)
            .send()
            .await
            .map_err(|e| format!("token-server request failed: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("token-server returned {}: {}", status, body));
        }

        let payload: serde_json::Value = response
            .json()
            .await
            .map_err(|e| format!("token-server invalid JSON response: {}", e))?;

        let token_candidates = [
            payload.get("access_token").and_then(|v| v.as_str()),
            payload.get("token").and_then(|v| v.as_str()),
            payload.get("bearer_token").and_then(|v| v.as_str()),
            payload
                .get("result")
                .and_then(|v| v.get("access_token"))
                .and_then(|v| v.as_str()),
            payload
                .get("result")
                .and_then(|v| v.get("token"))
                .and_then(|v| v.as_str()),
        ];

        for candidate in token_candidates.into_iter().flatten() {
            if let Some(normalized) = normalize_bearer_token(Some(candidate)) {
                return Ok(normalized);
            }
        }

        Err("token-server response missing access token".to_string())
    }

    let mcp_servers = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        workspace.mcp_servers
    };

    if mcp_servers.is_empty() {
        return Ok(Vec::new());
    }

    let fallback_oauth_token = oauth::get_valid_access_token(&app_handle).await.ok();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .map_err(|e| format!("Failed to create MCP test client: {}", e))?;
    let mut entries = mcp_servers.into_iter().collect::<Vec<_>>();
    entries.sort_by(|(a, _), (b, _)| a.cmp(b));

    let mut results = Vec::with_capacity(entries.len());
    for (server_name, server_config) in entries {
        let url = server_config.url.trim().to_string();
        if url.is_empty() {
            results.push(McpServerTestResult {
                server_name,
                url,
                ok: false,
                tool_count: 0,
                error: Some("Missing URL".to_string()),
            });
            continue;
        }

        let server_token = normalize_bearer_token(server_config.bearer_token.as_deref());
        let app_oauth_token = normalize_bearer_token(fallback_oauth_token.as_deref());
        let mut auth_source = if server_token.is_some() {
            "configured_bearer"
        } else {
            "none"
        };
        let mut auth_token = server_token;

        if auth_token.is_none() {
            if let Some(token_server_url) = server_config.token_server_url.as_deref() {
                match fetch_mcp_token_from_token_server(
                    &client,
                    token_server_url,
                    server_config.api_token.as_deref(),
                    fallback_oauth_token.as_deref(),
                )
                .await
                {
                    Ok(exchange_token) => {
                        auth_token = Some(exchange_token);
                        auth_source = "token_server_exchange";
                    }
                    Err(error) => {
                        eprintln!(
                            "[MCP TEST] Token exchange failed for {} ({}): {}",
                            server_name, token_server_url, error
                        );
                    }
                }
            }
        }

        if auth_token.is_none() {
            if let Some(user_token) = app_oauth_token {
                auth_token = Some(user_token);
                auth_source = "app_oauth_session";
            }
        }

        let mut request_builder = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");

        eprintln!(
            "[MCP TEST] Testing {} using auth_source={} has_token={} url={}",
            server_name,
            auth_source,
            auth_token.is_some(),
            url
        );

        if let Some(token) = auth_token.as_deref() {
            request_builder = request_builder.bearer_auth(token);
        }

        let init_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {
                    "name": "ida",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        });

        let init_response = request_builder
            .try_clone()
            .ok_or_else(|| "Failed to clone MCP request builder".to_string())?
            .json(&init_body)
            .send()
            .await;

        if let Err(error) = init_response {
            results.push(McpServerTestResult {
                server_name,
                url,
                ok: false,
                tool_count: 0,
                error: Some(format!("initialize request failed: {}", error)),
            });
            continue;
        }

        let list_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });

        let list_response = request_builder.json(&list_body).send().await;
        match list_response {
            Ok(response) => {
                let status = response.status();
                let body_text = response.text().await.unwrap_or_default();
                if !status.is_success() {
                    results.push(McpServerTestResult {
                        server_name,
                        url,
                        ok: false,
                        tool_count: 0,
                        error: Some(format!("tools/list returned {}: {}", status, body_text)),
                    });
                    continue;
                }

                let parsed = match parse_mcp_json_response(&body_text) {
                    Ok(value) => value,
                    Err(parse_error) => {
                        results.push(McpServerTestResult {
                            server_name,
                            url,
                            ok: false,
                            tool_count: 0,
                            error: Some(format!(
                                "tools/list parse failed: {}. body={}...",
                                parse_error,
                                body_text.chars().take(200).collect::<String>()
                            )),
                        });
                        continue;
                    }
                };

                if let Some(error) = parsed.get("error") {
                    results.push(McpServerTestResult {
                        server_name,
                        url,
                        ok: false,
                        tool_count: 0,
                        error: Some(format!("MCP error: {}", error)),
                    });
                    continue;
                }

                let tool_count = extract_tools_array(&parsed).map(|v| v.len()).unwrap_or(0);

                results.push(McpServerTestResult {
                    server_name,
                    url,
                    ok: true,
                    tool_count,
                    error: None,
                });
            }
            Err(error) => {
                results.push(McpServerTestResult {
                    server_name,
                    url,
                    ok: false,
                    tool_count: 0,
                    error: Some(format!("tools/list request failed: {}", error)),
                });
            }
        }
    }

    Ok(results)
}

#[tauri::command]
async fn discover_workspace_mcp_tools(
    state: State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<Vec<McpServerToolsResult>, String> {
    fn parse_mcp_json_response(body_text: &str) -> Result<serde_json::Value, String> {
        let trimmed = body_text.trim();
        if trimmed.is_empty() {
            return Err("empty response body".to_string());
        }

        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return Ok(parsed);
        }

        // Some gateways stream SSE frames with `data: {...}` lines.
        for line in trimmed.lines().rev() {
            let candidate = line.trim();
            if !candidate.starts_with("data:") {
                continue;
            }

            let payload = candidate.trim_start_matches("data:").trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }

            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(payload) {
                return Ok(parsed);
            }
        }

        Err("response was not valid JSON-RPC".to_string())
    }

    fn extract_tools_array(value: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
        value
            .get("result")
            .and_then(|v| v.get("tools"))
            .and_then(|v| v.as_array())
            .or_else(|| value.get("tools").and_then(|v| v.as_array()))
    }

    fn normalize_bearer_token(token: Option<&str>) -> Option<String> {
        let raw = token?.trim();
        if raw.is_empty() {
            return None;
        }

        let normalized = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .unwrap_or(raw)
            .trim();

        if normalized.is_empty() {
            None
        } else {
            Some(normalized.to_string())
        }
    }

    async fn fetch_mcp_token_from_token_server(
        client: &reqwest::Client,
        token_server_url: &str,
        api_token: Option<&str>,
        user_oauth_token: Option<&str>,
    ) -> Result<String, String> {
        let token_server_url = token_server_url.trim();
        if token_server_url.is_empty() {
            return Err("token server URL is empty".to_string());
        }

        let normalized_user_token = normalize_bearer_token(user_oauth_token);
        let normalized_api_token = normalize_bearer_token(api_token);

        let mut request = client
            .post(token_server_url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");

        if let Some(ref user_token) = normalized_user_token {
            request = request.bearer_auth(user_token);
        }

        if let Some(ref api_token_value) = normalized_api_token {
            request = request
                .header("x-api-token", api_token_value)
                .header("X-API-Token", api_token_value);
        }

        let request_body = serde_json::json!({
            "access_token": normalized_user_token,
            "token": normalized_user_token,
            "api_token": normalized_api_token,
        });

        let response = request
            .json(&request_body)
            .send()
            .await
            .map_err(|e| format!("token-server request failed: {}", e))?;

        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("token-server returned {}: {}", status, body));
        }

        let payload: serde_json::Value = response
            .json()
            .await
            .map_err(|e| format!("token-server invalid JSON response: {}", e))?;

        let token_candidates = [
            payload.get("access_token").and_then(|v| v.as_str()),
            payload.get("token").and_then(|v| v.as_str()),
            payload.get("bearer_token").and_then(|v| v.as_str()),
            payload
                .get("result")
                .and_then(|v| v.get("access_token"))
                .and_then(|v| v.as_str()),
            payload
                .get("result")
                .and_then(|v| v.get("token"))
                .and_then(|v| v.as_str()),
        ];

        for candidate in token_candidates.into_iter().flatten() {
            if let Some(normalized) = normalize_bearer_token(Some(candidate)) {
                return Ok(normalized);
            }
        }

        Err("token-server response missing access token".to_string())
    }

    let mcp_servers = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        workspace.mcp_servers
    };

    if mcp_servers.is_empty() {
        return Ok(Vec::new());
    }

    let fallback_oauth_token = oauth::get_valid_access_token(&app_handle).await.ok();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .map_err(|e| format!("Failed to create MCP discovery client: {}", e))?;

    let mut entries = mcp_servers.into_iter().collect::<Vec<_>>();
    entries.sort_by(|(a, _), (b, _)| a.cmp(b));

    let mut results = Vec::with_capacity(entries.len());
    for (server_name, server_config) in entries {
        let url = server_config.url.trim().to_string();
        if url.is_empty() {
            results.push(McpServerToolsResult {
                server_name,
                url,
                ok: false,
                tools: Vec::new(),
                error: Some("Missing URL".to_string()),
            });
            continue;
        }

        let server_token = normalize_bearer_token(server_config.bearer_token.as_deref());
        let app_oauth_token = normalize_bearer_token(fallback_oauth_token.as_deref());
        let mut auth_source = if server_token.is_some() {
            "configured_bearer"
        } else {
            "none"
        };
        let mut auth_token = server_token;

        if auth_token.is_none() {
            if let Some(token_server_url) = server_config.token_server_url.as_deref() {
                match fetch_mcp_token_from_token_server(
                    &client,
                    token_server_url,
                    server_config.api_token.as_deref(),
                    fallback_oauth_token.as_deref(),
                )
                .await
                {
                    Ok(exchange_token) => {
                        auth_token = Some(exchange_token);
                        auth_source = "token_server_exchange";
                    }
                    Err(error) => {
                        eprintln!(
                            "[MCP DISCOVER] Token exchange failed for {} ({}): {}",
                            server_name, token_server_url, error
                        );
                    }
                }
            }
        }

        if auth_token.is_none() {
            if let Some(user_token) = app_oauth_token {
                auth_token = Some(user_token);
                auth_source = "app_oauth_session";
            }
        }

        let mut request_builder = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");

        eprintln!(
            "[MCP DISCOVER] Discovering {} using auth_source={} has_token={} url={}",
            server_name,
            auth_source,
            auth_token.is_some(),
            url
        );

        if let Some(token) = auth_token.as_deref() {
            request_builder = request_builder.bearer_auth(token);
        }

        let init_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {
                    "name": "ida",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        });

        if let Err(error) = request_builder
            .try_clone()
            .ok_or_else(|| "Failed to clone MCP request builder".to_string())?
            .json(&init_body)
            .send()
            .await
        {
            results.push(McpServerToolsResult {
                server_name,
                url,
                ok: false,
                tools: Vec::new(),
                error: Some(format!("initialize request failed: {}", error)),
            });
            continue;
        }

        let list_body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });

        let list_response = request_builder.json(&list_body).send().await;
        match list_response {
            Ok(response) => {
                let status = response.status();
                let body_text = response.text().await.unwrap_or_default();
                if !status.is_success() {
                    results.push(McpServerToolsResult {
                        server_name,
                        url,
                        ok: false,
                        tools: Vec::new(),
                        error: Some(format!("tools/list returned {}: {}", status, body_text)),
                    });
                    continue;
                }

                let parsed = match parse_mcp_json_response(&body_text) {
                    Ok(value) => value,
                    Err(parse_error) => {
                        results.push(McpServerToolsResult {
                            server_name,
                            url,
                            ok: false,
                            tools: Vec::new(),
                            error: Some(format!(
                                "tools/list parse failed: {}. body={}...",
                                parse_error,
                                body_text.chars().take(200).collect::<String>()
                            )),
                        });
                        continue;
                    }
                };

                if let Some(error) = parsed.get("error") {
                    results.push(McpServerToolsResult {
                        server_name,
                        url,
                        ok: false,
                        tools: Vec::new(),
                        error: Some(format!("MCP error: {}", error)),
                    });
                    continue;
                }

                let tools = extract_tools_array(&parsed)
                    .map(|tool_values| {
                        tool_values
                            .iter()
                            .filter_map(|tool_value| {
                                let name = tool_value.get("name")?.as_str()?.trim().to_string();
                                if name.is_empty() {
                                    return None;
                                }

                                Some(McpDiscoveredTool {
                                    name,
                                    description: tool_value
                                        .get("description")
                                        .and_then(|v| v.as_str())
                                        .map(|v| v.to_string()),
                                    input_schema: tool_value
                                        .get("inputSchema")
                                        .or_else(|| tool_value.get("input_schema"))
                                        .cloned(),
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();

                results.push(McpServerToolsResult {
                    server_name,
                    url,
                    ok: true,
                    tools,
                    error: None,
                });
            }
            Err(error) => {
                results.push(McpServerToolsResult {
                    server_name,
                    url,
                    ok: false,
                    tools: Vec::new(),
                    error: Some(format!("tools/list request failed: {}", error)),
                });
            }
        }
    }

    Ok(results)
}

#[tauri::command]
fn set_active_vaults(
    app_handle: AppHandle,
    active_vaults: Vec<vaults::ActiveVault>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let admin_guard_active = active_admin_workspace_id(&app_handle).is_some();
    // Hold the vault_manager guard only as long as needed to write the
    // workspace config. Releasing it before we touch `session_db` (or emit
    // events that can re-enter Tauri commands) avoids an AB-BA deadlock
    // against handlers that take `session_db` first and then `vault_manager`
    // (e.g. realtime::handle_incoming_message and many session/account
    // commands).
    {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        manager
            .set_active_vaults(active_vaults.clone())
            .map_err(|e| e.to_string())?;
    }

    let active_vault_id = active_vaults.first().map(|vault| vault.vault_id.clone());
    if let Some(base_dir) = get_base_app_data_dir(&app_handle) {
        let profile_dir = profiles::resolve_active_profile_dir(&base_dir);
        if let Err(error) =
            profiles::save_last_active_vault(&profile_dir, active_vault_id.as_deref())
        {
            tracing::warn!(error = %error, vault_id = ?active_vault_id, "Failed to persist profile-scoped active workspace");
        }
    }
    let _ = app_handle.emit(
        "workspace-vault-changed",
        serde_json::json!({
            "active_vault_id": active_vault_id,
        }),
    );
    emit_unit_event_all_windows(&app_handle, "vaults-updated");

    // Never use an admin snapshot as the default scope for legacy rows. That
    // backfill is appropriate during an ordinary workspace switch, but would
    // permanently relabel actor data as customer data during impersonation.
    if !admin_guard_active {
        if let Some(active_vault_id_ref) = active_vault_id.as_deref() {
            if let Ok(db_guard) = state.session_db.lock() {
                if let Some(db) = db_guard.as_ref() {
                    match db.backfill_legacy_vault_ids(active_vault_id_ref) {
                        Ok(report) => {
                            if report.sessions_from_account_vault > 0
                                || report.sessions_to_default_vault > 0
                                || report.accounts_to_default_vault > 0
                                || report.accounts_aligned_to_linked_sessions_vault > 0
                                || report.talk_tracks_to_default_vault > 0
                            {
                                tracing::info!(
                                    sessions_from_account_vault = report.sessions_from_account_vault,
                                    sessions_to_default_vault = report.sessions_to_default_vault,
                                    accounts_to_default_vault = report.accounts_to_default_vault,
                                    accounts_aligned_to_linked_sessions_vault = report.accounts_aligned_to_linked_sessions_vault,
                                    talk_tracks_to_default_vault = report.talk_tracks_to_default_vault,
                                    active_vault_id = %active_vault_id_ref,
                                    "Backfilled unscoped local rows after workspace activation"
                                );
                            }
                        }
                        Err(error) => {
                            tracing::warn!(
                                error = %error,
                                active_vault_id = %active_vault_id_ref,
                                "Failed to backfill unscoped rows after workspace activation"
                            );
                        }
                    }
                }
            }
        }
    }

    acronyms::set_active_vault(active_vault_id.clone());
    vocabulary::set_active_vault(active_vault_id.clone());

    if let Some(workspace_dir) = get_workspace_app_data_dir(&app_handle) {
        let vault_id = active_vault_id.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) =
                acronyms::init_acronyms_for_vault(&workspace_dir, vault_id.as_deref()).await
            {
                tracing::warn!(error = %e, vault_id = ?vault_id, "Failed to load vault-scoped acronyms after vault switch");
            }

            if let Err(e) =
                vocabulary::init_vocabulary_for_vault(&workspace_dir, vault_id.as_deref()).await
            {
                tracing::warn!(error = %e, vault_id = ?vault_id, "Failed to load vault-scoped vocabulary after vault switch");
            }
        });
    }

    if !admin_guard_active {
        tauri::async_runtime::spawn(async move {
            for vault in active_vaults {
                let _ = realtime::send_mutation(
                    &app_handle,
                    realtime::SyncMessage::Subscribe {
                        vault_id: vault.vault_id,
                    },
                )
                .await;
            }
        });
    } else {
        tracing::warn!(
            active_vault_id = ?active_vault_id,
            "Admin guard active: skipped legacy backfill and realtime subscription"
        );
    }

    Ok(())
}

/// Import/create a local vault for an organization
/// This creates a new vault linked to the org, adds it to active vaults, and triggers a sync
/// If a vault already exists in the cloud for this org, we use that vault's ID to avoid duplicates
#[tauri::command]
async fn import_org_vault(
    handle: tauri::AppHandle,
    org_id: String,
    org_name: String,
    state: State<'_, AppState>,
) -> Result<vaults::Vault, String> {
    // Check if a vault already exists locally for this org
    {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        if let Some(existing) = manager
            .get_vault_for_org(&org_id)
            .map_err(|e| e.to_string())?
        {
            tracing::info!(
                org_id = %org_id,
                vault_id = %existing.id,
                "Organization vault already exists locally; returning existing vault"
            );
            return Ok(existing);
        }
    }

    // Check if a vault already exists in the cloud for this org - if so, use its ID
    let cloud_vault = match sync::CloudSyncClient::get_valid_access_token(&handle).await {
        Ok(access_token) => {
            let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
            match client.list_vaults(&access_token).await {
                Ok(cloud_vaults) => {
                    // Find a vault that belongs to this org
                    cloud_vaults
                        .into_iter()
                        .find(|v| v.org_id.as_deref() == Some(&org_id))
                }
                Err(e) => {
                    tracing::warn!(error = %e, "Failed to fetch cloud vaults, will create new vault ID");
                    None
                }
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, "No access token available, will create new vault ID");
            None
        }
    };

    let importing_user_domain = get_active_profile_email(&handle)
        .and_then(|email| email.split('@').nth(1).map(|d| d.to_lowercase()));
    let creator_domain = cloud_vault
        .as_ref()
        .and_then(|vault| {
            vault
                .owner_email
                .split('@')
                .nth(1)
                .map(|d| d.to_lowercase())
        })
        .or(importing_user_domain);

    // Create the vault for this org, using the cloud vault ID if one exists.
    // IMPORTANT: don't hold the vault manager lock across `set_active_vaults`.
    let (vault, next_active_vaults) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let vault = if let Some(ref cloud_vault) = cloud_vault {
            let cloud_id = &cloud_vault.vault_id;
            tracing::info!(cloud_vault_id = %cloud_id, org_id = %org_id, "Using existing cloud vault ID");
            manager
                .create_vault_with_id(
                    cloud_id,
                    &org_name,
                    Some(&org_id),
                    creator_domain.as_deref(),
                )
                .map_err(|e| e.to_string())?
        } else {
            manager
                .create_vault_for_org(&org_id, &org_name, creator_domain.as_deref())
                .map_err(|e| e.to_string())?
        };

        // Make the imported/created vault the active vault by placing it first.
        let workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        let mut next_active_vaults: Vec<vaults::ActiveVault> = workspace
            .active_vaults
            .into_iter()
            .filter(|v| v.vault_id != vault.id)
            .collect();

        next_active_vaults.insert(
            0,
            vaults::ActiveVault {
                vault_id: vault.id.clone(),
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
            },
        );
        for (idx, v) in next_active_vaults.iter_mut().enumerate() {
            v.priority = (idx + 1) as u32;
        }

        (vault, next_active_vaults)
    };

    // Apply activation using the canonical path so all side-effects run.
    set_active_vaults(handle.clone(), next_active_vaults, state)?;

    tracing::info!(vault_id = %vault.id, org_id = %org_id, cloud_vault_existed = cloud_vault.is_some(), creator_domain = ?creator_domain, "Created vault for org, triggering background sync");

    // Trigger a vault sync in the background so user can start using the app immediately
    let sync_handle = handle.clone();
    let sync_vault_id = vault.id.clone();
    tauri::async_runtime::spawn(async move {
        let state = sync_handle.state::<AppState>();
        match sync::sync_vault_from_cloud_internal(
            sync_handle.clone(),
            &state,
            sync_vault_id.clone(),
        )
        .await
        {
            Ok(result) => {
                tracing::info!(vault_id = %sync_vault_id, chunks_pulled = result.chunks_pulled, "Background sync completed");
                emit_unit_event_all_windows(&sync_handle, "sources-updated");

                match auto_link_calendar_events(
                    sync_handle.clone(),
                    sync_handle.state::<AppState>(),
                    None,
                    None,
                    None,
                )
                .await
                {
                    Ok(linked_count) => {
                        tracing::info!(
                            vault_id = %sync_vault_id,
                            linked_count,
                            "Initial calendar lookahead completed after org vault import"
                        );
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            vault_id = %sync_vault_id,
                            "Initial calendar lookahead failed after org vault import"
                        );
                    }
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, vault_id = %sync_vault_id, "Background sync failed, user can sync manually");
            }
        }
    });

    Ok(vault)
}

/// Import/create a local vault from an existing cloud vault ID
/// Used for personal vault bootstrap on fresh devices.
#[tauri::command]
async fn import_cloud_vault(
    handle: tauri::AppHandle,
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<vaults::Vault, String> {
    // Resolve vault metadata from the caller's normal cloud workspace list.
    // Guard network/bootstrap calls with timeouts so Join does not hang forever
    // when auth/sync endpoints are degraded.
    let access_token = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        sync::CloudSyncClient::get_valid_access_token(&handle),
    )
    .await
    .map_err(|_| "Timed out getting cloud access token".to_string())?
    .map_err(|e| e.to_string())?;

    let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
    let cloud_vaults = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        client.list_vaults(&access_token),
    )
    .await
    .map_err(|_| "Timed out loading cloud workspaces".to_string())?
    .map_err(|e| e.to_string())?;

    let cloud_vault = cloud_vaults
        .into_iter()
        .find(|v| v.vault_id == vault_id)
        .ok_or_else(|| format!("Cloud vault not found: {}", vault_id))?;

    import_cloud_vault_from_info(handle, cloud_vault, &state).await
}

/// Explicitly authorize one read-only workspace snapshot using the caller's
/// super-admin rights. The server audits this action; no membership is added.
#[tauri::command]
async fn open_admin_workspace(
    handle: tauri::AppHandle,
    workspace_id: String,
    previous_vault_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<sync::CloudVaultInfo, String> {
    let access_token = sync::CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;
    let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
    let cloud_vault = client
        .open_admin_workspace(&access_token, &workspace_id)
        .await
        .map_err(|e| e.to_string())?;

    let guard = AdminWorkspaceGuard {
        workspace_id: cloud_vault.vault_id.clone(),
        previous_vault_id: previous_vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        activated_at: chrono::Utc::now().timestamp(),
        created_local_vault: false,
    };

    // Persist before exposing the workspace to the webview. If persistence
    // fails, fail the open operation rather than allowing an unguarded view.
    persist_admin_workspace_guard(&handle, &guard)?;
    let mut current_guard = state
        .admin_workspace_guard
        .lock()
        .map_err(|error| format!("Failed to activate admin workspace guard: {error}"))?;
    *current_guard = Some(guard);

    Ok(cloud_vault)
}

fn ensure_admin_workspace_metadata(
    workspace: &sync::CloudVaultInfo,
    state: &AppState,
) -> Result<bool, String> {
    let manager_guard = state
        .vault_manager
        .lock()
        .map_err(|error| format!("Failed to access vault manager: {error}"))?;
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    if manager.get_vault(&workspace.vault_id).is_ok() {
        return Ok(false);
    }

    let creator_domain = workspace
        .owner_email
        .split('@')
        .nth(1)
        .map(|domain| domain.to_ascii_lowercase());
    let created = manager
        .create_vault_with_id(
            &workspace.vault_id,
            &workspace.name,
            workspace.org_id.as_deref(),
            creator_domain.as_deref(),
        )
        .map_err(|error| error.to_string())?;

    // Admin snapshot metadata must never participate in normal background
    // cloud sync, even when the workspace belongs to an organization.
    manager
        .update_vault(
            &created.id,
            crate::vaults::VaultUpdate {
                sync_enabled: Some(false),
                ..Default::default()
            },
        )
        .map_err(|error| error.to_string())?;

    Ok(true)
}

/// Hydrate a previously-authorized admin workspace as a read-only local
/// snapshot. The frontend persists the admin access marker before calling this
/// command, so workspace-triggered effects are already fail-closed.
#[tauri::command]
async fn hydrate_admin_workspace(
    handle: tauri::AppHandle,
    workspace: sync::CloudVaultInfo,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let workspace_id = workspace.vault_id.clone();
    let guarded_workspace_id = active_admin_workspace_id(&handle)
        .ok_or_else(|| "Admin workspace guard is not active".to_string())?;
    if guarded_workspace_id != workspace_id {
        return Err("Admin workspace guard does not match the requested snapshot".to_string());
    }

    // Deliberately do not call import_cloud_vault_from_info here. That normal
    // import path enables sync, backfills rows, subscribes realtime, and starts
    // calendar auto-linking—all prohibited for an admin snapshot.
    let created_local_vault = ensure_admin_workspace_metadata(&workspace, state.inner())?;
    if created_local_vault {
        let updated_guard = {
            let mut current_guard = state
                .admin_workspace_guard
                .lock()
                .map_err(|error| format!("Failed to update admin workspace guard: {error}"))?;
            let guard = current_guard
                .as_mut()
                .ok_or_else(|| "Admin workspace guard is not active".to_string())?;
            guard.created_local_vault = true;
            guard.clone()
        };
        persist_admin_workspace_guard(&handle, &updated_guard)?;
    }

    let access_token = sync::CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;
    let client = sync::CloudSyncClient::new(sync::SyncConfig::default());
    let data = client
        .pull_admin_workspace_data(&access_token, &workspace_id, 0)
        .await
        .map_err(|e| e.to_string())?;

    let should_isolate_snapshot = state
        .admin_workspace_guard
        .lock()
        .map_err(|error| format!("Failed to read admin workspace guard: {error}"))?
        .as_ref()
        .is_some_and(|guard| {
            guard.previous_vault_id.as_deref() != Some(guard.workspace_id.as_str())
        });
    if should_isolate_snapshot {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|error| format!("Failed to access session database: {error}"))?;
        let db = db_guard
            .as_ref()
            .ok_or_else(|| "Session DB not initialized".to_string())?;
        db.purge_admin_workspace_snapshot(&workspace_id)
            .map_err(|error| format!("Failed to isolate admin workspace snapshot: {error}"))?;
    }

    sync::apply_admin_workspace_data_internal(&handle, state.inner(), &data)
}

/// Release the process-wide admin guard only after the webview has restored
/// the actor's previous active workspace. Refuse to unlock while the admin
/// target is still active so background jobs can never resume against it.
#[tauri::command]
fn close_admin_workspace(
    handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state
        .admin_workspace_guard
        .lock()
        .map_err(|error| format!("Failed to read admin workspace guard: {error}"))?
        .clone();

    let Some(guard) = guard else {
        clear_admin_workspace_guard_file(&handle)?;
        return Ok(());
    };

    {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|error| format!("Failed to access vault manager: {error}"))?;
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        let active_workspace = manager
            .get_workspace_config()
            .map_err(|error| error.to_string())?
            .active_vaults
            .first()
            .map(|vault| vault.vault_id.clone());

        if active_workspace.as_deref() == Some(guard.workspace_id.as_str())
            && guard.previous_vault_id.as_deref() != Some(guard.workspace_id.as_str())
        {
            return Err(
                "Refusing to exit admin access until the actor workspace is restored".to_string(),
            );
        }
    }

    if guard.previous_vault_id.as_deref() != Some(guard.workspace_id.as_str()) {
        if let Ok(db_guard) = state.session_db.lock() {
            if let Some(db) = db_guard.as_ref() {
                db.purge_admin_workspace_snapshot(&guard.workspace_id)
                    .map_err(|error| {
                        format!("Failed to purge admin workspace snapshot: {error}")
                    })?;
            }
        }
    }

    if guard.created_local_vault {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|error| format!("Failed to access vault manager: {error}"))?;
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;
        if manager.get_vault(&guard.workspace_id).is_ok() {
            manager
                .delete_vault(&guard.workspace_id)
                .map_err(|error| format!("Failed to remove admin snapshot vault: {error}"))?;
        }
    }

    clear_admin_workspace_guard_file(&handle)?;
    let mut current_guard = state
        .admin_workspace_guard
        .lock()
        .map_err(|error| format!("Failed to clear admin workspace guard: {error}"))?;
    *current_guard = None;
    tracing::info!(workspace_id = %guard.workspace_id, "Released super-admin read-only guard");
    Ok(())
}

async fn import_cloud_vault_from_info(
    handle: tauri::AppHandle,
    cloud_vault: sync::CloudVaultInfo,
    state: &AppState,
) -> Result<vaults::Vault, String> {
    let vault_id = cloud_vault.vault_id.clone();

    // If already present locally, return it.
    {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        if let Ok(existing) = manager.get_vault(&vault_id) {
            return Ok(existing);
        }
    }

    let creator_domain = cloud_vault
        .owner_email
        .split('@')
        .nth(1)
        .map(|d| d.to_lowercase());

    // Create local vault with the same cloud ID to preserve identity.
    let vault = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or_else(|| "Vault manager not initialized".to_string())?;

        let vault = manager
            .create_vault_with_id(
                &cloud_vault.vault_id,
                &cloud_vault.name,
                cloud_vault.org_id.as_deref(),
                creator_domain.as_deref(),
            )
            .map_err(|e| e.to_string())?;

        // Cloud-imported vaults should participate in sync/realtime even if personal.
        // (Org vaults are already sync-enabled by default.)
        let vault = manager
            .update_vault(
                &vault.id,
                crate::vaults::VaultUpdate {
                    sync_enabled: Some(true),
                    ..Default::default()
                },
            )
            .unwrap_or(vault);

        // Ensure imported vault is available in active workspace selection.
        let mut workspace = manager.get_workspace_config().map_err(|e| e.to_string())?;
        let already_active = workspace
            .active_vaults
            .iter()
            .any(|active| active.vault_id == vault.id);

        if !already_active {
            workspace.active_vaults.push(vaults::ActiveVault {
                vault_id: vault.id.clone(),
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: (workspace.active_vaults.len() + 1) as u32,
            });
            manager
                .set_active_vaults(workspace.active_vaults)
                .map_err(|e| e.to_string())?;
        }

        vault
    };

    tracing::info!(
        vault_id = %vault.id,
        cloud_owner = %cloud_vault.owner_email,
        org_id = ?cloud_vault.org_id,
        "Imported cloud vault locally; triggering background sync"
    );

    // Trigger a background pull for the newly imported vault.
    let sync_handle = handle.clone();
    let sync_vault_id = vault.id.clone();
    tauri::async_runtime::spawn(async move {
        let state = sync_handle.state::<AppState>();
        match sync::sync_vault_from_cloud_internal(
            sync_handle.clone(),
            &state,
            sync_vault_id.clone(),
        )
        .await
        {
            Ok(result) => {
                tracing::info!(vault_id = %sync_vault_id, chunks_pulled = result.chunks_pulled, "Background sync completed for imported cloud vault");
                emit_unit_event_all_windows(&sync_handle, "sources-updated");

                match auto_link_calendar_events(
                    sync_handle.clone(),
                    sync_handle.state::<AppState>(),
                    None,
                    None,
                    None,
                )
                .await
                {
                    Ok(linked_count) => {
                        tracing::info!(
                            vault_id = %sync_vault_id,
                            linked_count,
                            "Initial calendar lookahead completed after cloud vault import"
                        );
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            vault_id = %sync_vault_id,
                            "Initial calendar lookahead failed after cloud vault import"
                        );
                    }
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, vault_id = %sync_vault_id, "Background sync failed for imported cloud vault");
            }
        }
    });

    emit_unit_event_all_windows(&handle, "vaults-updated");

    Ok(vault)
}

/// Get vault for a specific organization (if one exists locally)
#[tauri::command]
fn get_vault_for_org(
    org_id: String,
    state: State<'_, AppState>,
) -> Result<Option<vaults::Vault>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .get_vault_for_org(&org_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_vault_sources(
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<vectordb::DocumentationSource>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();
    db_guard.get_sources().map_err(|e| e.to_string())
}

/// Search chunks within a vault using full-text search
#[tauri::command]
fn search_vault_chunks(
    vault_id: String,
    query: String,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<vectordb::VaultSearchResult>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    let db = manager.get_vault_db(&vault_id).map_err(|e| e.to_string())?;
    let db_guard = db.lock().unwrap();
    db_guard
        .search_vault_chunks(&vault_id, &query, limit.unwrap_or(50))
        .map_err(|e| e.to_string())
}

// ==================== Keyword Trigger Commands ====================

/// Get all keyword triggers
#[tauri::command]
fn get_keyword_triggers(state: State<'_, AppState>) -> Result<Vec<vaults::KeywordTrigger>, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.get_keyword_triggers().map_err(|e| e.to_string())
}

/// Create a new keyword trigger
#[tauri::command]
fn create_keyword_trigger(
    keywords: Vec<String>,
    fts_query: String,
    state: State<'_, AppState>,
) -> Result<vaults::KeywordTrigger, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .create_keyword_trigger(keywords, &fts_query)
        .map_err(|e| e.to_string())
}

/// Update a keyword trigger
#[tauri::command]
fn update_keyword_trigger(
    id: String,
    keywords: Option<Vec<String>>,
    fts_query: Option<String>,
    enabled: Option<bool>,
    state: State<'_, AppState>,
) -> Result<vaults::KeywordTrigger, String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .update_keyword_trigger(&id, keywords, fts_query.as_deref(), enabled)
        .map_err(|e| e.to_string())
}

/// Delete a keyword trigger
#[tauri::command]
fn delete_keyword_trigger(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager
        .delete_keyword_trigger(&id)
        .map_err(|e| e.to_string())
}

/// Clear all keyword triggers
#[tauri::command]
fn clear_keyword_triggers(state: State<'_, AppState>) -> Result<(), String> {
    let manager_guard = state.vault_manager.lock().unwrap();
    let manager = manager_guard
        .as_ref()
        .ok_or_else(|| "Vault manager not initialized".to_string())?;

    manager.clear_keyword_triggers().map_err(|e| e.to_string())
}

/// Generate AI-powered keyword trigger suggestions based on indexed docs
#[tauri::command]
async fn generate_trigger_suggestions(
    state: State<'_, AppState>,
) -> Result<Vec<TriggerSuggestion>, String> {
    // Get sample content from indexed docs
    let sample_content = {
        let manager_guard = state
            .vault_manager
            .lock()
            .map_err(|_| "Failed to access vault manager".to_string())?;

        match manager_guard.as_ref() {
            Some(vm) => vm
                .get_sample_chunk_info_for_chat(15)
                .map_err(|e| format!("Failed to get sample content: {}", e))?,
            None => return Ok(vec![]),
        }
    };

    if sample_content.is_empty() {
        return Ok(vec![]);
    }

    // Build context from samples
    let doc_context: String = sample_content
        .iter()
        .take(12)
        .map(|(title, heading, preview)| {
            format!(
                "- {} > {}: {}",
                title,
                heading,
                preview.chars().take(150).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let prompt = format!(
        r#"Based on this indexed documentation, suggest exactly 3 keyword triggers for an instant search feature.
Each trigger should detect when a user mentions certain topics and run a relevant search query.

Documentation samples:
{}

Return ONLY a JSON array with exactly 3 objects, each having:
- "keywords": array of 2-4 trigger words/phrases that users might say
- "fts_query": a search query string to find relevant docs (use OR for multiple terms)

Example format:
[
  {{"keywords": ["pricing", "cost", "how much"], "fts_query": "pricing OR cost OR subscription"}},
  {{"keywords": ["api", "integration"], "fts_query": "api OR integration OR webhook"}}
]

Return ONLY the JSON array, no other text."#,
        doc_context
    );

    let messages = vec![chat::ChatMessage {
        role: "user".to_string(),
        content: prompt,
    }];

    #[derive(serde::Serialize)]
    struct ChatRequest {
        model: String,
        messages: Vec<chat::ChatMessage>,
        temperature: f32,
        max_tokens: u32,
    }

    let request = ChatRequest {
        model: chat::GROQ_FAST_MODEL.to_string(),
        messages,
        temperature: 0.7,
        max_tokens: 500,
    };

    let response = proxy::proxy_post_json(proxy::endpoints::GROQ_CHAT, &request, None)
        .await
        .map_err(|e| format!("Failed to call Groq: {}", e))?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("API error: {}", error_text));
    }

    #[derive(serde::Deserialize)]
    struct Choice {
        message: ChoiceMessage,
    }

    #[derive(serde::Deserialize)]
    struct ChoiceMessage {
        content: String,
    }

    #[derive(serde::Deserialize)]
    struct ChatResponse {
        choices: Vec<Choice>,
    }

    let chat_response: ChatResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    let content = chat_response
        .choices
        .first()
        .map(|c| c.message.content.clone())
        .unwrap_or_default();

    // Parse suggestions from response
    let suggestions: Vec<TriggerSuggestion> =
        serde_json::from_str(&content).unwrap_or_else(|_| vec![]);

    Ok(suggestions.into_iter().take(3).collect())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct TriggerSuggestion {
    keywords: Vec<String>,
    fts_query: String,
}

#[tauri::command]
async fn copy_note_image_to_clipboard(
    image_src: Option<String>,
    image_bytes: Option<Vec<u8>>,
) -> Result<(), String> {
    let bytes = if let Some(bytes) = image_bytes {
        if bytes.is_empty() {
            return Err("Image bytes were empty".to_string());
        }
        bytes
    } else {
        let src = image_src
            .as_deref()
            .ok_or_else(|| "No image source provided".to_string())?;

        if src.starts_with("data:") {
            let (header, payload) = src
                .split_once(',')
                .ok_or_else(|| "Invalid data URL image source".to_string())?;
            if !header.contains(";base64") {
                return Err("Only base64 data URL images are supported".to_string());
            }

            use base64::Engine as _;
            base64::engine::general_purpose::STANDARD
                .decode(payload)
                .map_err(|e| format!("Failed to decode data URL image: {}", e))?
        } else if src.starts_with("http://") || src.starts_with("https://") {
            let response = reqwest::Client::new()
                .get(src)
                .send()
                .await
                .map_err(|e| format!("Failed to fetch image: {}", e))?;

            if !response.status().is_success() {
                return Err(format!(
                    "Image fetch failed with status {}",
                    response.status()
                ));
            }

            response
                .bytes()
                .await
                .map_err(|e| format!("Failed reading image bytes: {}", e))?
                .to_vec()
        } else {
            return Err("Unsupported image source format".to_string());
        }
    };

    let decoded = image::load_from_memory(&bytes)
        .map_err(|e| format!("Failed to decode image bytes: {}", e))?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();

    let mut clipboard = arboard::Clipboard::new()
        .map_err(|e| format!("Failed to access system clipboard: {}", e))?;
    clipboard
        .set_image(arboard::ImageData {
            width: width as usize,
            height: height as usize,
            bytes: Cow::Owned(rgba.into_raw()),
        })
        .map_err(|e| format!("Failed to copy image to clipboard: {}", e))?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize tracing subscriber for structured logging
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_target(false)
        .init();

    // Set up panic hook for better crash reporting
    std::panic::set_hook(Box::new(|panic_info| {
        eprintln!("[PANIC] Application panicked!");
        if let Some(s) = panic_info.payload().downcast_ref::<&str>() {
            eprintln!("[PANIC] Panic message: {}", s);
        }
        if let Some(location) = panic_info.location() {
            eprintln!(
                "[PANIC] Location: {}:{}:{}",
                location.file(),
                location.line(),
                location.column()
            );
        }
        eprintln!(
            "[PANIC] Backtrace:\n{:?}",
            std::backtrace::Backtrace::capture()
        );
    }));

    // Helper function to get env var at compile-time (production) or runtime (dev)
    let get_env = |key: &str, compile_time_val: &str| -> Option<String> {
        // In production builds, compile_time_val will be the actual value
        // In dev builds where env! fails, it will be empty string
        if !compile_time_val.is_empty() {
            Some(compile_time_val.to_string())
        } else {
            // Fallback to runtime env var for development
            std::env::var(key).ok()
        }
    };

    // Initialize OAuth state if credentials are available
    let oauth_state = {
        let client_id = get_env("DESKTOP_OAUTH2_CLIENT_ID", env!("DESKTOP_OAUTH2_CLIENT_ID"));
        // Only the optional public installed-app parameter may be supplied at runtime.
        let client_secret = std::env::var("DESKTOP_OAUTH2_CLIENT_SECRET").ok()
            .filter(|v| !v.trim().is_empty());
        let auth_url = get_env("DESKTOP_OAUTH2_AUTH_URL", env!("DESKTOP_OAUTH2_AUTH_URL"));
        let token_url = get_env("DESKTOP_OAUTH2_TOKEN_URL", env!("DESKTOP_OAUTH2_TOKEN_URL"));

        match (client_id, auth_url, token_url) {
            (Some(cid), Some(aurl), Some(turl)) => {
                Some(oauth::AuthState::new(cid, aurl, turl, client_secret))
            }
            _ => {
                eprintln!("[WARN] OAuth credentials not found. OAuth will be disabled.");
                None
            }
        }
    };

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_macos_permissions::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            set_window_glass,
            set_window_zoom,
            track_telemetry_event,
            track_telemetry_feature,
            track_telemetry_error,
            track_telemetry_performance,
            get_admin_analytics_stats,
            get_admin_analytics_daily_stats,
            get_admin_analytics_recent_events,
            get_admin_analytics_users,
            get_admin_website_analytics,
            get_payment_email_campaign,
            save_payment_email_campaign,
            send_payment_email_campaign_test,
            launch_payment_email_campaign,
            get_admin_workspace_metrics,
            get_admin_workspace_users,
            get_admin_workspace_navigation,
            get_workspace_features,
            get_workspace_domain_join,
            update_workspace_domain_join,
            get_workspace_comment_emails,
            update_workspace_comment_emails,
            get_admin_workspace_features,
            update_admin_workspace_features,
            update_admin_workspace_navigation,
            get_workspace_navigation_config,
            update_workspace_navigation_config,
            archive_admin_workspace,
            restore_admin_workspace,
            get_admin_access_requests,
            dismiss_admin_access_request,
            get_admin_error_stats,
            get_admin_performance_stats,
            get_admin_health_detailed,
            get_recommendations_diagnostics,
            get_active_profile,
            switch_active_profile,
            list_profiles,
            start_audio_capture,
            stop_audio_capture,
            get_audio_status,
            get_default_input_device,
            open_sound_settings,
            start_input_monitor,
            get_input_monitor_level,
            start_device_change_monitor,
            list_audio_source_apps,
            send_chat_message,
            send_account_chat_message,
            doc_chat,
            agent_chat,
            docs_only_search,
            generate_chat_suggestions,
            // Doc chat thread commands
            create_doc_chat_thread,
            get_doc_chat_threads,
            get_doc_chat_thread,
            update_doc_chat_thread_title,
            delete_doc_chat_thread,
            add_doc_chat_message,
            get_doc_chat_messages,
            update_doc_chat_message,
            generate_chat_title,
            // Talk tracks commands
            create_talk_track,
            list_talk_tracks,
            get_talk_track,
            update_talk_track_title,
            update_talk_track_icon,
            update_talk_track_content,
            delete_talk_track,
            reorder_talk_tracks,
            index_documents,
            check_pending_indexing,
            resume_pending_indexing,
            cancel_pending_indexing,
            ingest_url_docs,
            index_google_doc,
            search_google_docs_files,
            get_google_picker_config,
            index_text_snippet,
            get_vector_db_stats,
            get_documentation_sources,
            get_source_name_by_url,
            get_source_chunks,
            get_source_file_tree,
            get_chunks_for_file,
            delete_chunks_by_directory,
            delete_documentation_source,
            check_source_needs_refresh,
            refresh_documentation_source,
            clear_all_documentation,
            toggle_test_mode,
            inject_test_transcription,
            process_transcript_for_recommendations,
            get_system_prompt,
            set_system_prompt,
            get_default_system_prompt,
            get_docs_base_url,
            set_docs_base_url,
            get_instant_recommendations_enabled,
            set_instant_recommendations_enabled,
            show_notification_window,
            close_notification_window,
            get_frontmost_window_context,
            create_session,
            find_session_by_calendar_event,
            end_session,
            add_session_duration,
            update_session_title,
            link_session_to_calendar_event,
            unlink_session_from_calendar_event,
            refresh_linked_calendar_event,
            share_session_with_team,
            resolve_account_local_id,
            resolve_session_local_id,
            resolve_account_canonical_id,
            resolve_account_canonical_ids,
            resolve_session_canonical_id,
            resolve_session_canonical_ids,
            get_current_session_id,
            set_current_session_id,
            get_session_share_link,
            get_account_share_link,
            open_session_by_link,
            save_session_transcription,
            import_session_transcript,
            sessions::transcript_speakers::get_transcript_speakers,
            sessions::transcript_speakers::set_transcript_speaker,
            sessions::transcript_speakers::refresh_transcript_speakers,
            save_session_chat_message,
            save_session_recommendation,
            save_session_note,
            get_session_note,
            get_session_notes_for_sessions,
            get_all_sessions,
            get_sessions_page,
            global_search,
            delete_session,
            clear_session_transcriptions,
            clear_session_chat_messages,
            get_session_data,
            generate_meeting_notes,
            enhance_session_notes,
            suggest_session_tasks,
            // Account management commands
            enhance_prospects,
            discover_prospects,
            remove_prospect_attribute_background,
            create_account,
            get_account,
            get_all_accounts,
            get_all_accounts_with_stats,
            get_prospects_page,
            get_account_stage_transitions,
            get_account_updates,
            update_account,
            merge_accounts,
            get_account_merge_matches,
            update_account_assignees,
            delete_account,
            find_account_by_domain,
            set_account_parent,
            remove_account_parent,
            get_account_parent,
            get_parent_account_members,
            link_session_to_account,
            unlink_session_from_account,
            auto_link_calendar_events,
            auto_link_calendar_events_detailed,
            repair_account_people_sync,
            sync_calendar_event_times,
            sync_calendar_event_times_detailed,
            refresh_upcoming_calendar_events,
            get_account_sessions,
            save_account_note,
            get_account_note,
            get_account_notes,
            get_account_tasks,
            get_all_account_tasks,
            get_tasks_page,
            create_account_task,
            update_account_task,
            update_task_assignees,
            delete_account_task,
            get_account_session_notes,
            delete_account_note,
            get_account_comments,
            get_recent_account_comments,
            add_account_comment,
            update_account_comment,
            delete_account_comment,
            export_markdown_to_file,
            save_image_to_downloads,
            resource_preview::preview_pinned_file,
            storage::get_local_storage_usage,
            storage::open_local_storage_folder,
            storage::clear_cached_account_icons,
            // Pinned resources commands
            save_pinned_resource,
            get_session_pinned_resources,
            get_session_pinned_resources_for_sessions,
            delete_pinned_resource,
            update_pinned_resource_title,
            get_account_pinned_resources,
            get_recent_account_pinned_resources,
            save_account_pinned_resource,
            generate_account_pinned_notes_markdown,
            generate_account_handoff_markdown,
            fetch_page_title,
            get_chat_model,
            set_chat_model,
            get_acronyms,
            set_acronyms,
            add_acronym,
            remove_acronym,
            get_custom_vocabulary,
            set_custom_vocabulary,
            add_vocabulary_term,
            oauth::authenticate,
            oauth::authenticate_add_account,
            oauth::start_google_doc_picker_flow,
            oauth::get_user_info,
            oauth::update_user_profile,
            oauth::get_access_token,
            oauth::get_valid_access_token_command,
            oauth::get_upcoming_calendar_events,
            oauth::get_account_emails,
            oauth::get_account_email_page,
            oauth::get_account_email_sync_status,
            oauth::get_email_notification_preferences,
            oauth::update_email_notification_preferences,
            oauth::get_account_email_inline_image,
            people::people_identity,
            oauth::get_calendar_event_by_id,
            oauth::register_calendar_watch,
            oauth::sign_out,
            copy_note_image_to_clipboard,
            // Cloud sync commands (vault-centric)
            sync::get_sync_status,
            sync::get_sync_server_url,
            sync::list_cloud_vaults,
            sync::resolve_cloud_vault_by_slug,
            sync::list_deleted_cloud_vaults,
            sync::restore_deleted_cloud_vault,
            sync::get_sync_organizations,
            sync::get_org_users,
            sync::get_vault_users,
            sync::can_write_to_org,
            sync::create_organization,
            sync::upload_note_image,
            sync::resolve_note_image,
            sync::upload_pinned_resource_file,
            sync::delete_pinned_resource_files,
            sync::push_source_to_cloud,
            sync::sync_source_metadata_to_cloud,
            sync::delete_source_from_cloud,
            sync::list_cloud_vault_sources,
            sync::download_vault_source_from_cloud,
            sync::sync_vault_from_cloud,
            sync::bootstrap_user_data_from_cloud,
            sync::trigger_sync,
            sync::get_sync_manager_status,
            sync::set_background_sync_enabled,
            sync::set_calendar_sync_enabled,
            sync::set_vault_content_sync_enabled,
            import_gong_transcript,
            import_gong_account_context,
            get_gong_integration,
            start_gong_oauth,
            save_gong_integration,
            test_gong_integration,
            disconnect_gong_integration,
            // Beta admin commands
            sync::check_super_admin,
            sync::list_beta_users,
            sync::grant_beta_access,
            sync::add_org_user,
            sync::remove_org_user,
            sync::add_vault_user,
            sync::remove_vault_user,
            sync::update_org_user_name,
            sync::update_org_user_name_local_first,
            sync::update_vault_user_name_local_first,
            sync::get_org_user_name_mutation_statuses,
            sync::get_vault_user_name_mutation_statuses,
            sync::flush_pending_org_user_name_updates,
            sync::retry_org_user_name_update,
            sync::retry_vault_user_name_update,
            sync::discard_org_user_name_update,
            sync::discard_vault_user_name_update,
            sync::revoke_beta_access,
            sync::send_beta_invite,
            sync::send_org_invite,
            sync::send_vault_invite,
            sync::block_user,
            sync::unblock_user,
            sync::submit_bug_report,
            sync::list_bug_reports,
            sync::update_bug_status,
            update_source_folder,
            update_source_name,
            update_source_excluded_paths,
            get_source_excluded_paths,
            get_all_folders,
            updater::check_for_updates,
            updater::install_update,
            updater::get_app_version,
            updater::get_app_build_info,
            // Vault commands
            list_vaults,
            create_vault,
            delete_vault,
            nuke_workspace,
            restore_workspace,
            update_vault,
            get_vault,
            get_workspace_config,
            set_workspace_fiscal_year_config,
            set_workspace_home_coming_up_limit,
            set_workspace_mcp_servers,
            set_workspace_account_stages,
            set_workspace_calendar_domain_rules,
            set_workspace_account_handoff_config,
            set_workspace_calendar_metrics_config,
            set_workspace_calendar_lookahead_config,
            test_workspace_mcp_servers,
            discover_workspace_mcp_tools,
            set_active_vaults,
            import_org_vault,
            import_cloud_vault,
            open_admin_workspace,
            hydrate_admin_workspace,
            close_admin_workspace,
            get_vault_for_org,
            get_vault_sources,
            search_vault_chunks,
            // Keyword trigger commands
            get_keyword_triggers,
            create_keyword_trigger,
            update_keyword_trigger,
            delete_keyword_trigger,
            clear_keyword_triggers,
            generate_trigger_suggestions,
            get_subscription_status,
            open_subscription_checkout,
            open_customer_portal,
            // Learning/Correction commands
            add_correction,
            find_similar_corrections,
            list_corrections,
            update_correction,
            delete_correction,
            get_corrections_count,
            get_correction_by_query,
            // Realtime sync commands
            realtime::get_realtime_status,
            realtime::set_realtime_enabled,
            realtime::set_presence_view,
            // Avatar commands
            account_favicons::get_cached_account_favicon,
            avatar::get_avatar,
            avatar::generate_avatar,
            avatar::delete_avatar,
            // People commands
            find_hunter_contacts,
            get_account_people,
            get_session_people,
            upsert_person,
            upsert_account_person,
            delete_account_person_link,
        ]);

    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(tauri_nspanel::init());
    }

    // Add OAuth state if available
    if let Some(state) = oauth_state {
        builder = builder.manage(state);
    }

    // Add sync manager state
    builder = builder.manage(sync::SyncManagerState::default());

    // Add realtime state
    builder = builder.manage(realtime::RealtimeState::new());

    builder
        .setup(|app| {
            // Stash the AppHandle so the proxy layer can emit free-tier-required events
            // from inside non-command code (e.g. AI request paths that hit a 402).
            proxy::set_app_handle(app.handle().clone());

            // Restore the durable admin guard before any startup/background
            // service can enqueue sync, realtime, or calendar writes.
            let app_state = app.state::<AppState>();
            restore_admin_workspace_guard(&app.handle(), app_state.inner());

            let app_menu = build_app_menu(&app.handle())?;
            app.set_menu(app_menu)?;

            let app_handle = app.handle();
            let menu = build_tray_menu_loading(&app_handle, tray_meetings_heading_for_now())?;

            // Build tray icon
            #[cfg(target_os = "macos")]
            let icon_bytes = include_bytes!("../../src/assets/ida-alt-no-bg-white.png");
            #[cfg(not(target_os = "macos"))]
            let icon_bytes = include_bytes!("../../src/assets/ida-plus-no-bg.png");

            let icon_image = image::load_from_memory(icon_bytes)
                .map_err(|e| format!("Failed to load tray icon: {}", e))?
                .into_rgba8();
            let (width, height) = icon_image.dimensions();
            let icon_raw = icon_image.into_raw();
            let icon = tauri::image::Image::new(&icon_raw, width, height);

            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(icon)
                .icon_as_template(true)
                .menu(&menu)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "tray-new-session" => {
                            let _ = app.emit("menu-new-session", ());
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "tray-start-recording" => {
                            let _ = app.emit("menu-start-recording", ());
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "tray-close" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.hide();
                            }
                        }
                        "tray-quit-completely" => {
                            QUIT_REQUESTED.store(true, Ordering::SeqCst);
                            app.exit(0);
                        }
                        _ => {
                            if let Some(idx) = id
                                .strip_prefix("tray-meeting-")
                                .and_then(|rest| rest.parse::<usize>().ok())
                            {
                                let app_handle = app.clone();
                                tauri::async_runtime::spawn(async move {
                                    let event = {
                                        tray_meetings_cache()
                                            .lock()
                                            .ok()
                                            .and_then(|guard| guard.get(idx).cloned())
                                    };
                                    let Some(event) = event else {
                                        return;
                                    };

                                    // Selecting a meeting from the tray should also pull up the
                                    // Google Meet link (join URL). Fall back to the calendar
                                    // event link if no Meet URL is available.
                                    let join_url = event
                                        .hangout_link
                                        .clone()
                                        .unwrap_or_else(|| event.html_link.clone());
                                    if !join_url.trim().is_empty() {
                                        if let Err(err) = app_handle
                                            .opener()
                                            .open_url(join_url, None::<&str>)
                                        {
                                            tracing::warn!(error = %err, "Failed to open tray meeting join url");
                                        }
                                    }

                                    let session_id = match open_or_create_session_for_calendar_event(
                                        app_handle.clone(),
                                        event,
                                    )
                                    .await
                                    {
                                        Ok(id) => id,
                                        Err(err) => {
                                            tracing::warn!(error = %err, "Failed to open/create session for tray meeting");
                                            return;
                                        }
                                    };

                                    show_and_focus_main_window(&app_handle);
                                    let _ = app_handle.emit("tray-open-session", session_id);
                                });
                            }
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    // Intentionally do nothing on simple tray icon clicks.
                    // The tray menu items control window visibility explicitly.
                    let _ = (tray, event);
                })
                .build(app)?;

            // Periodically refresh tray menu so meeting line items remain accurate
            // as time passes (e.g., past meetings drop off automatically).
            {
                let tray_refresh_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        if QUIT_REQUESTED.load(Ordering::SeqCst) {
                            break;
                        }

                        // Align refresh to quarter-hour boundaries (00/15/30/45) since
                        // meetings typically end on those marks.
                        let sleep_for = {
                            use chrono::Timelike;

                            let now = chrono::Local::now();
                            let base = now
                                .with_second(0)
                                .and_then(|v| v.with_nanosecond(0))
                                .unwrap_or(now);

                            let minutes_past = base.minute() as i64;
                            let mut minutes_to_add = 15 - (minutes_past % 15);
                            if minutes_to_add == 0 {
                                minutes_to_add = 15;
                            }

                            // Small buffer so we refresh just after the clock flips.
                            let next = base
                                + chrono::Duration::minutes(minutes_to_add)
                                + chrono::Duration::seconds(5);

                            (next - now)
                                .to_std()
                                .unwrap_or(std::time::Duration::from_secs(0))
                        };

                        tokio::time::sleep(sleep_for).await;

                        if QUIT_REQUESTED.load(Ordering::SeqCst) {
                            break;
                        }

                        refresh_tray_menu(tray_refresh_handle.clone());
                    }
                });
            }

            // Handle deep link events (e.g., OAuth callback redirects)
            // When we receive a deep link, bring the main window to focus
            // Register deep link scheme in development mode (Linux/Windows only)
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }

            // Initialize and cleanup temp audio directory
            std::thread::spawn(move || {
                let rt = tokio::runtime::Runtime::new().unwrap();
                rt.block_on(async {
                    let _ = transcription::cleanup_temp_audio_dir().await;
                });
            });

            build_main_window(&app.handle(), "main")?;

            // Initialize vault manager and load existing data (scoped to active profile)
            let state = app.state::<AppState>();
            let app_handle = app.handle();
            if let Ok(base_path) = resolve_base_app_data_dir(&app_handle) {
                let scoped_path = profiles::resolve_active_profile_dir(&base_path);
                let shared_workspace_dir = profiles::shared_workspace_dir(&base_path);

                // Migrate legacy data from root to profile directory if needed
                match profiles::migrate_legacy_data_to_profile(&base_path, &scoped_path) {
                    Ok(migrated) => {
                        if migrated {
                            tracing::info!("Successfully migrated legacy data to profile directory on startup");
                        }
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "Failed to migrate legacy data on startup, continuing with existing profile data");
                    }
                }

                if let Err(err) = profiles::ensure_shared_workspace_data(&base_path, &scoped_path)
                {
                    tracing::warn!(error = %err, "Failed to migrate profile workspace data to shared storage");
                }

                if let Err(err) = initialize_profile_data(
                    &app_handle,
                    state.inner(),
                    &shared_workspace_dir,
                    &scoped_path,
                ) {
                    tracing::error!(error = %err, "Failed to initialize profile data");
                }
            }

            // Start background sync
            sync::start_background_sync(app.handle().clone());

            // Start realtime WebSocket sync
            realtime::start_realtime_sync(app.handle().clone());

            // Start backend-owned meeting indicator monitor when enabled.
            if ENABLE_MEETING_INDICATOR_MONITORING {
                start_meeting_indicator_monitor(app.handle().clone());
            }

            // Keep main windows healthy: if the WebView renderer disconnects,
            // recover automatically instead of leaving a blank window.
            start_webview_health_monitor(app.handle().clone());

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                #[cfg(target_os = "macos")]
                {
                    // Only primary app windows stay resident. Auxiliary windows such
                    // as meeting notifications must be allowed to close normally.
                    if should_monitor_main_window_label(window.label()) {
                        let _ = window.hide();
                        api.prevent_close();
                    }
                }
            }
        })
        .on_menu_event(|app, event| {
            match event.id().as_ref() {
                "menu-about" => {
                    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
                    let specs = build_about_specs(app);
                    let specs_for_clipboard = specs.clone();
                    app.dialog()
                        .message(specs)
                        .title("About Ida")
                        .kind(MessageDialogKind::Info)
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            "Copy".to_string(),
                            "OK".to_string(),
                        ))
                        .show(move |copy_pressed| {
                            if !copy_pressed {
                                return;
                            }

                            match arboard::Clipboard::new()
                                .and_then(|mut clipboard| clipboard.set_text(specs_for_clipboard))
                            {
                                Ok(()) => {}
                                Err(err) => {
                                    warn!(error = %err, "Failed to copy About specs to clipboard");
                                }
                            }
                        });
                }
                "menu-check-for-updates" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-check-for-updates", ());
                }
                "new-window" => {
                    if let Err(err) = open_new_window(app) {
                        error!(error = %err, "Failed to open new window");
                    }
                }
                "new-session" => {
                    let _ = app.emit("menu-new-session", ());
                }
                "new-account" => {
                    let _ = app.emit("menu-new-account", ());
                }
                "menu-open-settings" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings", ());
                }
                "menu-open-settings-profile" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "profile");
                }
                "menu-open-settings-storage" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "storage");
                }
                "menu-open-settings-workspace" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "workspace");
                }
                "menu-open-settings-workflow" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "workflow");
                }
                "menu-open-settings-cloud-sync" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "cloud-sync");
                }
                "menu-open-settings-documentation" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "documentation");
                }
                "menu-open-settings-integrations" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "integrations");
                }
                "menu-open-settings-system-prompt" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "system-prompt");
                }
                "menu-open-settings-vocabulary" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "vocabulary");
                }
                "menu-open-settings-acronyms" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "acronyms");
                }
                "menu-open-settings-shortcuts" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "shortcuts");
                }
                "menu-open-settings-permissions" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "permissions");
                }
                "menu-open-settings-appearance" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "appearance");
                }
                "menu-open-settings-developer" => {
                    show_and_focus_main_window(app);
                    let _ = app.emit("menu-open-settings-section", "developer");
                }
                "close-window" => {
                    if let Some(window) = app
                        .webview_windows()
                        .values()
                        .find(|window| window.is_focused().unwrap_or(false))
                    {
                        let _ = window.close();
                    } else if let Some(window) = app.get_webview_window("main") {
                        let _ = window.close();
                    }
                }
                "quit" => {
                    QUIT_REQUESTED.store(true, Ordering::SeqCst);
                    app.exit(0);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            match &event {
                RunEvent::Ready => dock_icon::install(),
                RunEvent::ExitRequested { api, .. } => {
                    if !QUIT_REQUESTED.load(Ordering::SeqCst) {
                        // Prevent the app from exiting when all windows are closed,
                        // but allow exit when the user explicitly quits
                        api.prevent_exit();
                    }
                }
                RunEvent::Reopen {..} => {
                    // Handle dock icon click on macOS
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                _ => {}
            }
            #[cfg(not(target_os = "macos"))]
            if let RunEvent::ExitRequested { api, .. } = &event {
                if !QUIT_REQUESTED.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
        });
}

// Learning/Correction commands for reinforcement learning
#[tauri::command]
fn add_correction(
    query: String,
    original_response: String,
    corrected_response: String,
    feedback_type: String,
    context: Option<String>,
    state: State<'_, AppState>,
) -> Result<i64, String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    let correction = learning::NewCorrection {
        query,
        original_response,
        corrected_response,
        feedback_type,
        context,
    };

    learning_db
        .add_correction(correction)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn find_similar_corrections(
    query: String,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<learning::SimilarCorrection>, String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db
        .find_similar_corrections(&query, limit.unwrap_or(5))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_corrections(
    feedback_type: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<learning::Correction>, String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db
        .list_corrections(
            feedback_type.as_deref(),
            limit.unwrap_or(50),
            offset.unwrap_or(0),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn update_correction(
    correction_id: i64,
    corrected_response: String,
    context: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db
        .update_correction(correction_id, &corrected_response, context.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_correction(correction_id: i64, state: State<'_, AppState>) -> Result<(), String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db
        .delete_correction(correction_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_corrections_count(state: State<'_, AppState>) -> Result<i64, String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db.count_corrections().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_correction_by_query(
    query: String,
    original_response: String,
    state: State<'_, AppState>,
) -> Result<Option<learning::Correction>, String> {
    let learning_db_guard = state.learning_db.lock().unwrap();
    let learning_db = learning_db_guard
        .as_ref()
        .ok_or("Learning database not initialized")?;

    learning_db
        .get_correction_by_query(&query, &original_response)
        .map_err(|e| e.to_string())
}

// Subscription commands
async fn get_subscription_status_internal(
    app: &AppHandle,
    workspace: Option<&str>,
) -> Result<subscription::SubscriptionStatus, String> {
    // Get access token from OAuth state if authenticated
    let access_token = if let Some(auth_state) = app.try_state::<oauth::AuthState>() {
        if let Ok(token) = auth_state.access_token.lock() {
            token.clone()
        } else {
            None
        }
    } else {
        None
    };

    // Check server for subscription status (trial is managed server-side)
    if let Some(ref token) = access_token {
        let proxy_url = match proxy::get_proxy_url() {
            Some(url) => url.to_string(),
            None => {
                error!("[Subscription] PROXY_URL not configured at build time");
                return Err("Proxy URL not configured".to_string());
            }
        };

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        match client
            .get(format!("{}/api/subscription/subscription", proxy_url))
            .headers(subscription::workspace_headers(workspace))
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
        {
            Ok(response) => {
                if response.status().is_success() {
                    match response.json::<subscription::SubscriptionStatus>().await {
                        Ok(server_status) => {
                            info!("[Subscription] Server returned: is_beta={}, status={}, is_active={}",
                                server_status.is_beta, server_status.status, server_status.is_active);
                            return Ok(server_status);
                        }
                        Err(e) => {
                            error!("[Subscription] Failed to parse server response: {}", e);
                        }
                    }
                } else {
                    error!(
                        "[Subscription] Server returned error status: {}",
                        response.status()
                    );
                }
            }
            Err(e) => {
                error!("[Subscription] Failed to reach server: {}", e);
            }
        }
    }

    // A missing token or temporary server failure is not an entitlement decision.
    // Returning a fabricated inactive status here causes startup races (especially
    // during `tauri:dev`) to lock the whole app behind the subscription modal.
    // Let the caller retry.
    Err("Unable to verify subscription status".to_string())
}

async fn ensure_subscription_allows_talk_track_writes(
    app: &AppHandle,
    state: &AppState,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Ok(());
    }
    let workspace = get_primary_active_workspace_vault_id(state);
    let status = get_subscription_status_internal(app, workspace.as_deref()).await?;
    if status.is_active || status.is_beta {
        return Ok(());
    }

    Err(format!(
        "Talk track changes require an active trial or subscription (current status: {}).",
        status.status
    ))
}

#[tauri::command]
async fn get_subscription_status(
    app: AppHandle,
    workspace_id: Option<String>,
) -> Result<subscription::SubscriptionStatus, String> {
    get_subscription_status_internal(&app, workspace_id.as_deref()).await
}

#[tauri::command]
async fn open_subscription_checkout(
    app: AppHandle,
    workspace_id: Option<String>,
) -> Result<(), String> {
    let token = oauth::get_valid_access_token(&app).await?;
    let checkout = subscription::get_checkout_session(token, workspace_id.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    app.opener()
        .open_url(checkout.checkout_url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_customer_portal(app: AppHandle, workspace_id: Option<String>) -> Result<(), String> {
    let token = oauth::get_valid_access_token(&app).await?;
    let portal = subscription::get_portal_session(token, workspace_id.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    app.opener()
        .open_url(portal.portal_url, None::<&str>)
        .map_err(|e| e.to_string())
}

// ============================================================================
// People commands
// ============================================================================

fn normalize_entity_id_value(value: &serde_json::Value, label: &str) -> Result<String, String> {
    match value {
        serde_json::Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Err(format!("{} id is required", label))
            } else {
                Ok(trimmed.to_string())
            }
        }
        serde_json::Value::Number(raw) => Ok(raw.to_string()),
        serde_json::Value::Null => Err(format!("{} id is required", label)),
        _ => Err(format!("Invalid {} id", label)),
    }
}

fn resolve_account_people_id(
    _db: &sessions::SessionDB,
    account_id: &str,
) -> Result<String, String> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err("Account id is required".to_string());
    }
    // Identity: account id IS the UUID
    Ok(trimmed.to_string())
}

/// Search Hunter for professional contacts associated with a company domain.
#[tauri::command]
async fn find_hunter_contacts(
    domain: String,
    limit: Option<u8>,
    department: Option<String>,
    seniority: Option<String>,
    decision_maker: Option<bool>,
) -> Result<serde_json::Value, String> {
    if domain.trim().is_empty() {
        return Err("A company domain is required".to_string());
    }
    let body = serde_json::json!({
        "domain": domain,
        "limit": limit.unwrap_or(10).clamp(1, 10),
        "department": department.filter(|value| !value.trim().is_empty()),
        "seniority": seniority.filter(|value| !value.trim().is_empty()),
        "decisionMaker": decision_maker.unwrap_or(true),
    });
    let response = proxy::proxy_post_json(proxy::endpoints::HUNTER_DOMAIN_SEARCH, &body, None)
        .await
        .map_err(|error| format!("Contact search failed: {error}"))?;
    let status = response.status();
    let response_body = response
        .text()
        .await
        .map_err(|error| format!("Contact search response could not be read: {error}"))?;
    let payload = serde_json::from_str::<serde_json::Value>(&response_body);
    if !status.is_success() {
        let message = payload
            .as_ref()
            .ok()
            .and_then(|payload| {
                payload
                    .get("errors")
                    .and_then(|errors| errors.as_array())
                    .and_then(|errors| errors.first())
                    .and_then(|error| error.get("details"))
                    .and_then(|details| details.as_str())
                    .or_else(|| payload.get("message").and_then(|message| message.as_str()))
            })
            .or_else(|| {
                let message = response_body.trim();
                (!message.is_empty()).then_some(message)
            })
            .unwrap_or("Contact search failed");
        return Err(message.to_string());
    }
    payload.map_err(|error| format!("Contact search returned an unreadable response: {error}"))
}

/// List all people for an account (joined with person profile + account overrides).
#[tauri::command]
fn get_account_people(
    app_state: tauri::State<AppState>,
    vault_id: String,
    account_id: serde_json::Value,
) -> Result<Vec<sessions::AccountPersonRecord>, String> {
    let account_id = normalize_entity_id_value(&account_id, "account")?;
    let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Database not initialized")?;
    let account_people_id = resolve_account_people_id(db, &account_id)?;
    let now = chrono::Utc::now().timestamp();
    if let Err(e) =
        db.backfill_account_people_from_account_sessions(&vault_id, &account_people_id, now)
    {
        tracing::debug!(
            vault_id = %vault_id,
            account_id = %account_people_id,
            error = %e,
            "Account people repair from linked session participants failed (non-fatal)"
        );
    }
    if let Err(e) = db.canonicalize_account_people_for_account(&vault_id, &account_people_id, now) {
        tracing::debug!(
            vault_id = %vault_id,
            account_id = %account_people_id,
            error = %e,
            "Account people canonicalization failed (non-fatal)"
        );
    }
    db.list_account_people(&vault_id, &account_people_id)
        .map_err(|e| e.to_string())
}

/// List all people for a session (joined with person profile).
#[tauri::command]
fn get_session_people(
    app_state: tauri::State<AppState>,
    vault_id: String,
    session_id: String,
) -> Result<Vec<sessions::SessionPersonRecord>, String> {
    let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
    let db = db_guard.as_ref().ok_or("Database not initialized")?;
    db.list_session_people(&vault_id, &session_id)
        .map_err(|e| e.to_string())
}

/// Create or update a Person record and emit a sync mutation.
#[tauri::command]
async fn upsert_person(
    app: AppHandle,
    app_state: tauri::State<'_, AppState>,
    id: Option<String>,
    vault_id: String,
    canonical_email: String,
    name: Option<String>,
    title: Option<String>,
    is_internal: Option<bool>,
    internal_user_email: Option<String>,
) -> Result<String, String> {
    let now = chrono::Utc::now().timestamp();
    let canonical_email = canonical_email.trim().to_lowercase();
    let resolved_person_id = {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        let existing_person = db
            .get_person_by_email(&vault_id, &canonical_email)
            .map_err(|e| e.to_string())?;
        let primary_email = existing_person
            .as_ref()
            .map(|p| p.canonical_email.as_str())
            .unwrap_or(&canonical_email);
        let created_at = existing_person
            .as_ref()
            .map(|person| person.created_at)
            .unwrap_or(now);
        let updated_at = existing_person
            .as_ref()
            .map(|person| std::cmp::max(now, person.updated_at + 1))
            .unwrap_or(now);
        let person_id = existing_person
            .as_ref()
            .map(|person| person.id.clone())
            .or(id)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        db.upsert_person(
            &person_id,
            &vault_id,
            primary_email,
            name.as_deref(),
            title.as_deref(),
            is_internal.unwrap_or(false),
            internal_user_email.as_deref(),
            created_at,
            updated_at,
        )
        .map_err(|e| e.to_string())?;
        db.get_person_id_by_email(&vault_id, &canonical_email)
            .map_err(|e| e.to_string())?
            .unwrap_or_else(|| person_id.clone())
    };
    let created_at = {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        db.get_person_by_email(&vault_id, &canonical_email)
            .map_err(|e| e.to_string())?
            .map(|person| person.created_at)
            .unwrap_or(now)
    };
    let updated_at = {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        db.get_person_by_email(&vault_id, &canonical_email)
            .map_err(|e| e.to_string())?
            .map(|person| person.updated_at)
            .unwrap_or(now)
    };
    let person_id_clone = resolved_person_id.clone();
    let vault_id_clone = vault_id.clone();
    let canonical_email_clone = canonical_email.clone();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::realtime::send_mutation(
            &app_clone,
            ida_sync::SyncMessage::Person(ida_sync::PersonMutation {
                action: ida_sync::MutationAction::Update,
                id: person_id_clone,
                data: Some(ida_sync::PersonData {
                    person_identity: None,
                    vault_id: vault_id_clone,
                    canonical_email: canonical_email_clone,
                    name,
                    title,
                    is_internal: is_internal.unwrap_or(false),
                    internal_user_email,
                    created_at,
                    updated_at,
                }),
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(now),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await;
    });
    crate::sync_events::emit_sync_data_changed(
        &app,
        "upsert_person",
        &[crate::sync_events::SyncDomain::People],
    );
    crate::sync::trigger_sync_soon(app.clone());
    Ok(resolved_person_id)
}

/// Create or update an AccountPerson link (account-context name/role override).
#[tauri::command]
async fn upsert_account_person(
    app: AppHandle,
    app_state: tauri::State<'_, AppState>,
    id: Option<String>,
    vault_id: String,
    account_id: serde_json::Value,
    person_id: String,
    override_role: Option<String>,
) -> Result<String, String> {
    let account_id = normalize_entity_id_value(&account_id, "account")?;
    let now = chrono::Utc::now().timestamp();
    let ap_id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let account_people_id = {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        resolve_account_people_id(db, &account_id)?
    };
    {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        db.upsert_account_person(
            &ap_id,
            &vault_id,
            &account_people_id,
            &person_id,
            override_role.as_deref(),
            now,
            now,
        )
        .map_err(|e| e.to_string())?;
    }
    let ap_id_clone = ap_id.clone();
    let vault_id_clone = vault_id.clone();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::realtime::send_mutation(
            &app_clone,
            ida_sync::SyncMessage::AccountPerson(ida_sync::AccountPersonMutation {
                action: ida_sync::MutationAction::Update,
                id: ap_id_clone,
                data: Some(ida_sync::AccountPersonData {
                    vault_id: vault_id_clone,
                    account_id: account_people_id,
                    person_id,
                    override_role,
                    created_at: now,
                    updated_at: now,
                }),
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(now),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await;
    });
    crate::sync_events::emit_sync_data_changed(
        &app,
        "upsert_account_person",
        &[crate::sync_events::SyncDomain::People],
    );
    crate::sync::trigger_sync_soon(app.clone());
    Ok(ap_id)
}

/// Delete an AccountPerson link.
#[tauri::command]
async fn delete_account_person_link(
    app: AppHandle,
    app_state: tauri::State<'_, AppState>,
    id: String,
    vault_id: String,
) -> Result<(), String> {
    let vault_id = vault_id.trim().to_string();
    if vault_id.is_empty() {
        return Err("Vault id is required".to_string());
    }
    {
        let db_guard = app_state.session_db.lock().map_err(|e| e.to_string())?;
        let db = db_guard.as_ref().ok_or("Database not initialized")?;
        let deleted = db
            .delete_account_person_for_vault(&id, &vault_id)
            .map_err(|e| e.to_string())?;
        if !deleted {
            return Err("Person link not found in this vault".to_string());
        }
        db.add_tombstone("account_person", &id)
            .map_err(|e| e.to_string())?;
    }
    let id_clone = id.clone();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::realtime::send_mutation(
            &app_clone,
            ida_sync::SyncMessage::AccountPerson(ida_sync::AccountPersonMutation {
                action: ida_sync::MutationAction::Delete,
                id: id_clone,
                data: None,
                mutation_id: Some(uuid::Uuid::new_v4().to_string()),
                device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
                client_ts: Some(chrono::Utc::now().timestamp()),
                origin_connection_id: None,
                server_seq: None,
                server_ts: None,
            }),
        )
        .await;
    });
    crate::sync_events::emit_sync_data_changed(
        &app,
        "delete_account_person",
        &[crate::sync_events::SyncDomain::People],
    );
    crate::sync::trigger_sync_soon(app.clone());
    Ok(())
}
