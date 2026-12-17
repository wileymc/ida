use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tracing::{debug, warn};

pub const EVENT_ACCOUNTS_UPDATED: &str = "accounts-updated";
pub const EVENT_SESSIONS_UPDATED: &str = "sessions-updated";
pub const EVENT_ACCOUNT_NOTES_UPDATED: &str = "account-notes-updated";
pub const EVENT_SESSION_NOTES_UPDATED: &str = "session-notes-updated";
pub const EVENT_ACCOUNT_COMMENTS_UPDATED: &str = "account-comments-updated";
pub const EVENT_ACCOUNT_TASKS_UPDATED: &str = "account-tasks-updated";
pub const EVENT_ACCOUNT_STAGE_TRANSITIONS_UPDATED: &str = "account-stage-transitions-updated";
pub const EVENT_PINNED_RESOURCES_UPDATED: &str = "pinned-resources-updated";
pub const EVENT_TALK_TRACKS_UPDATED: &str = "talk-tracks-updated";
pub const EVENT_PEOPLE_UPDATED: &str = "people-updated";
pub const EVENT_VAULTS_UPDATED: &str = "vaults-updated";
pub const EVENT_SOURCES_UPDATED: &str = "sources-updated";
pub const EVENT_SYNC_DATA_CHANGED: &str = "sync-data-changed";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncDomain {
    Accounts,
    Sessions,
    AccountNotes,
    SessionNotes,
    AccountComments,
    AccountTasks,
    AccountStageTransitions,
    PinnedResources,
    TalkTracks,
    People,
    Vaults,
    Sources,
    Calendar,
    Workspace,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncDataChangedPayload {
    pub reason: String,
    pub domains: Vec<SyncDomain>,
}

pub fn emit_event_all_windows<T>(handle: &AppHandle, event: &str, payload: T)
where
    T: Serialize + Clone,
{
    let window_labels: Vec<String> = handle.webview_windows().keys().cloned().collect();
    debug!(event, target_windows = ?window_labels, "backend emit event");

    if let Err(error) = handle.emit(event, payload.clone()) {
        warn!(event, error = %error, "backend app-level emit failed");
    }

    for (label, window) in handle.webview_windows() {
        if let Err(error) = window.emit(event, payload.clone()) {
            warn!(event, target_window = %label, error = %error, "backend window emit failed");
            crate::note_webview_failure_and_maybe_recover(
                handle,
                &label,
                "window emit failed",
                &error.to_string(),
            );
        }
    }

    if event != EVENT_SYNC_DATA_CHANGED {
        if let Some(domains) = domains_for_event(event) {
            emit_sync_data_changed(handle, event, &domains);
        }
    }
}

pub fn emit_unit_event_all_windows(handle: &AppHandle, event: &str) {
    emit_event_all_windows(handle, event, ());
}

pub fn emit_sync_data_changed(handle: &AppHandle, reason: &str, domains: &[SyncDomain]) {
    emit_event_all_windows(
        handle,
        EVENT_SYNC_DATA_CHANGED,
        SyncDataChangedPayload {
            reason: reason.to_string(),
            domains: domains.to_vec(),
        },
    );
}

pub fn emit_accounts_updated(handle: &AppHandle) {
    emit_unit_event_all_windows(handle, EVENT_ACCOUNTS_UPDATED);
}

pub fn emit_sessions_updated(handle: &AppHandle) {
    emit_unit_event_all_windows(handle, EVENT_SESSIONS_UPDATED);
}

fn domains_for_event(event: &str) -> Option<Vec<SyncDomain>> {
    match event {
        EVENT_ACCOUNTS_UPDATED => Some(vec![SyncDomain::Accounts]),
        EVENT_SESSIONS_UPDATED => Some(vec![SyncDomain::Sessions]),
        EVENT_ACCOUNT_NOTES_UPDATED => Some(vec![SyncDomain::AccountNotes, SyncDomain::Accounts]),
        EVENT_SESSION_NOTES_UPDATED => Some(vec![SyncDomain::SessionNotes, SyncDomain::Sessions]),
        EVENT_ACCOUNT_COMMENTS_UPDATED => {
            Some(vec![SyncDomain::AccountComments, SyncDomain::Accounts])
        }
        EVENT_ACCOUNT_TASKS_UPDATED => Some(vec![SyncDomain::AccountTasks, SyncDomain::Accounts]),
        EVENT_ACCOUNT_STAGE_TRANSITIONS_UPDATED => Some(vec![
            SyncDomain::AccountStageTransitions,
            SyncDomain::Accounts,
        ]),
        EVENT_PINNED_RESOURCES_UPDATED => Some(vec![
            SyncDomain::PinnedResources,
            SyncDomain::Sessions,
            SyncDomain::Accounts,
        ]),
        EVENT_TALK_TRACKS_UPDATED => Some(vec![SyncDomain::TalkTracks]),
        EVENT_PEOPLE_UPDATED => Some(vec![SyncDomain::People]),
        EVENT_VAULTS_UPDATED => Some(vec![SyncDomain::Vaults, SyncDomain::Workspace]),
        EVENT_SOURCES_UPDATED => Some(vec![SyncDomain::Sources]),
        "account-updated" => Some(vec![SyncDomain::Accounts]),
        "session-updated" => Some(vec![SyncDomain::Sessions]),
        "chunks-updated" => Some(vec![SyncDomain::Sources]),
        "calendar-updated" => Some(vec![SyncDomain::Calendar]),
        "workspace-vault-changed" => Some(vec![SyncDomain::Workspace, SyncDomain::Vaults]),
        _ => None,
    }
}
