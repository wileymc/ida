use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{
    postgres::{PgConnection, PgPoolOptions, PgRow},
    PgPool, Row,
};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::note_crdt;
use crate::sync::CloudVaultInfo;
use ida_shared::types::{CalendarDomainRules, FiscalYearConfig};

const EMBEDDING_DIMENSIONS: usize = 1536;
pub const DEFAULT_TRIAL_DAYS: i64 = 14;
const SECONDS_PER_DAY: i64 = 86_400;

const WORKSPACE_RUNTIME_ROLE: &str = "ida_workspace_runtime";

/// Tenant context applied at the database connection boundary. Workspace IDs are
/// serialized as JSON so arbitrary IDs cannot escape a delimiter-based setting.
#[derive(Clone, Debug)]
pub struct WorkspaceDbContext {
    pub actor_email: String,
    pub workspace_ids: Vec<String>,
}

tokio::task_local! {
    static WORKSPACE_DB_CONTEXT: WorkspaceDbContext;
}

async fn apply_workspace_connection_context(conn: &mut PgConnection) -> Result<(), sqlx::Error> {
    // A connection may have been returned by a cancelled request. Always reset it
    // before applying the current task's identity.
    sqlx::query("RESET ROLE").execute(&mut *conn).await?;
    sqlx::query("SELECT set_config('ida.workspace_ids', '', false), set_config('ida.actor_email', '', false)")
        .execute(&mut *conn)
        .await?;

    let Ok(context) = WORKSPACE_DB_CONTEXT.try_with(Clone::clone) else {
        return Ok(());
    };

    sqlx::query(&format!("SET ROLE {WORKSPACE_RUNTIME_ROLE}"))
        .execute(&mut *conn)
        .await?;
    let workspace_ids = serde_json::to_string(&context.workspace_ids)
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
    sqlx::query(
        "SELECT set_config('ida.workspace_ids', $1, false), set_config('ida.actor_email', $2, false)",
    )
    .bind(workspace_ids)
    .bind(context.actor_email.trim().to_ascii_lowercase())
    .execute(&mut *conn)
    .await?;

    Ok(())
}

async fn reset_workspace_connection_context(conn: &mut PgConnection) -> Result<(), sqlx::Error> {
    sqlx::query("RESET ROLE").execute(&mut *conn).await?;
    sqlx::query("SELECT set_config('ida.workspace_ids', '', false), set_config('ida.actor_email', '', false)")
        .execute(&mut *conn)
        .await?;
    Ok(())
}

fn infer_display_name_from_email(email: &str) -> Option<String> {
    let local_part = email.split('@').next()?.trim();
    if local_part.is_empty() {
        return None;
    }

    let segments: Vec<String> = local_part
        .split(['.', '_', '-'])
        .filter_map(|segment| {
            let cleaned: String = segment
                .chars()
                .filter(|char| char.is_ascii_alphanumeric())
                .collect();

            if cleaned.is_empty() {
                return None;
            }

            let mut chars = cleaned.chars();
            let first = chars.next()?.to_ascii_uppercase();
            let rest: String = chars.as_str().to_ascii_lowercase();
            Some(format!("{}{}", first, rest))
        })
        .collect();

    if segments.is_empty() {
        return None;
    }

    Some(segments.join(" "))
}

fn normalize_username_input(value: &str) -> String {
    value.trim().trim_start_matches('@').to_ascii_lowercase()
}

fn sanitize_generated_username_base(value: &str) -> String {
    let normalized = normalize_username_input(value);
    let mut output = String::with_capacity(normalized.len());
    let mut last_was_dash = false;

    for ch in normalized.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-' {
            output.push(ch);
            last_was_dash = false;
        } else if !last_was_dash {
            output.push('-');
            last_was_dash = true;
        }
    }

    let trimmed = output.trim_matches('-');
    let normalized_start =
        trimmed.trim_start_matches(|ch: char| !(ch.is_ascii_lowercase() || ch.is_ascii_digit()));

    if normalized_start.is_empty() {
        "user".to_string()
    } else {
        normalized_start.to_string()
    }
}

fn is_valid_username(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };

    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }

    value.len() <= 32
        && chars.all(|ch| {
            ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
        })
}

fn username_slug_from_email(email: &str) -> String {
    let local_part = email.split('@').next().unwrap_or(email);
    sanitize_generated_username_base(local_part)
}

fn format_username_handle(base_slug: &str, suffix: Option<u32>) -> String {
    let suffix_text = suffix.map(|value| value.to_string());
    let max_base_len = match suffix_text.as_deref() {
        Some(value) => 31usize.saturating_sub(value.len()),
        None => 32,
    }
    .max(1);

    let base: String = base_slug.chars().take(max_base_len).collect();

    match suffix_text {
        Some(value) => format!("{}-{}", base, value),
        None => base,
    }
}

#[cfg(test)]
mod username_tests {
    use super::*;

    #[test]
    fn sanitize_generated_username_base_enforces_alnum_prefix() {
        assert_eq!(sanitize_generated_username_base(".start"), "start");
        assert_eq!(sanitize_generated_username_base("_team-user"), "team-user");
        assert_eq!(sanitize_generated_username_base("---._"), "user");
    }

    #[test]
    fn username_slug_from_email_returns_valid_handle_base() {
        let slug = username_slug_from_email("._alpha-team@example.com");
        assert_eq!(slug, "alpha-team");
        assert!(is_valid_username(&slug));
    }

    #[test]
    fn newly_assigned_recipients_are_normalized_deduped_and_exclude_actor() {
        let prior = vec!["existing@example.com".to_string()];
        let final_values = vec![
            " Existing@Example.com ".to_string(),
            "new@example.com".to_string(),
            "NEW@example.com".to_string(),
            "actor@example.com".to_string(),
            "".to_string(),
        ];

        assert_eq!(
            newly_assigned_recipients(&prior, &final_values, "Actor@Example.com"),
            vec!["new@example.com"]
        );
    }
}

mod email_archive;
mod gmail_sync;
mod migrations;
mod realtime;

// ============================================================================
// Data Types
// ============================================================================

/// Document chunk stored in the cloud database
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentChunk {
    pub id: String,
    pub vault_id: String,
    pub source_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: i32,
    pub url: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
}

/// Chunk data uploaded from client
#[derive(Debug, Deserialize)]
pub struct DocumentChunkUpload {
    pub id: String,
    pub source_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: i32,
    pub url: Option<String>,
    #[serde(default)]
    pub embedding: Option<Vec<f32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    /// Content hash for delta sync (SHA-256 of content)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

/// Request to check which chunks need to be uploaded (delta sync)
#[derive(Debug, Deserialize)]
pub struct CheckChunksRequest {
    /// List of (chunk_id, content_hash) pairs to check
    pub chunks: Vec<ChunkHashCheck>,
}

#[derive(Debug, Deserialize)]
pub struct ChunkHashCheck {
    pub id: String,
    pub content_hash: String,
}

/// Response indicating which chunks need to be uploaded
#[derive(Debug, Serialize)]
pub struct CheckChunksResponse {
    /// Chunk IDs that need to be uploaded (don't exist or have different content)
    pub needs_upload: Vec<String>,
    /// Number of chunks that are already up-to-date
    pub already_synced: usize,
}

/// Response for sync operations
#[derive(Debug, Serialize)]
pub struct SyncResponse {
    pub chunks: Vec<DocumentChunk>,
    pub deleted_ids: Vec<String>,
    pub server_version: i64,
    /// Total number of chunks available (for pagination)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<i64>,
    /// Whether there are more chunks to fetch
    #[serde(default)]
    pub has_more: bool,
}

/// User permissions for an organization
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserPermission {
    pub email: String,
    pub org_id: String,
    pub can_read: bool,
    pub can_write: bool,
    pub can_admin: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgUserProfile {
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub can_read: bool,
    pub can_write: bool,
    pub can_admin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct RecordShareEntry {
    pub shared_with_email: String,
    pub created_by: String,
    pub created_at: i64,
}

/// Source metadata for admin listing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSource {
    pub source_id: String,
    pub vault_id: String,
    pub source_name: String,
    pub source_type: String,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

/// Organization info with user permission
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationInfo {
    pub id: String,
    pub name: String,
    pub permission: String, // "admin", "write", "read"
}

// ============================================================================
// User Data Types (for cross-device sync) — re-exported from ida-shared
// ============================================================================

pub use ida_shared::types::{
    CloudAccount, CloudAccountComment, CloudAccountNote, CloudAccountStageTransition,
    CloudAccountTask,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskAssignmentEmailPayload {
    pub actor_name: String,
    pub task_id: String,
    pub task_title: String,
    pub due_date: Option<String>,
    pub account_name: Option<String>,
    #[serde(default)]
    pub account_domain: Option<String>,
    pub vault_name: String,
    pub vault_slug: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountCommentEmailPayload {
    #[serde(default)]
    pub vault_id: String,
    pub actor_name: String,
    pub account_id: String,
    pub account_name: String,
    pub account_slug: String,
    #[serde(default)]
    pub account_domain: Option<String>,
    pub comment_content: String,
    pub vault_name: String,
    pub vault_slug: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EmailNotificationDelivery {
    pub event_key: String,
    pub notification_type: String,
    pub recipient_email: String,
    pub payload: Value,
    pub attempts: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct EmailNotificationPreferences {
    pub enabled: bool,
    pub task_assigned: bool,
    pub account_comments: bool,
}

fn parse_assignees(raw: Option<String>) -> Vec<String> {
    raw.and_then(|value| serde_json::from_str::<Vec<String>>(&value).ok())
        .unwrap_or_default()
}

fn newly_assigned_recipients(
    prior: &[String],
    final_values: &[String],
    actor: &str,
) -> Vec<String> {
    let prior_normalized: std::collections::HashSet<String> = prior
        .iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect();
    let actor = actor.trim().to_ascii_lowercase();
    final_values
        .iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != &actor && !prior_normalized.contains(value))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn value_to_opt_string(value: Option<&Value>) -> Option<String> {
    value.and_then(|raw| match raw {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        _ => Some(raw.to_string()),
    })
}

fn value_to_string(value: Option<&Value>, fallback: &str) -> String {
    value_to_opt_string(value).unwrap_or_else(|| fallback.to_string())
}

fn value_to_i32(value: Option<&Value>, fallback: i32) -> i32 {
    value
        .and_then(|raw| raw.as_i64())
        .and_then(|parsed| i32::try_from(parsed).ok())
        .unwrap_or(fallback)
}

fn value_to_bool(value: Option<&Value>, fallback: bool) -> bool {
    value.and_then(Value::as_bool).unwrap_or(fallback)
}

fn json_value_to_string(value: Option<Value>) -> Option<String> {
    value.map(|raw| raw.to_string())
}

fn should_preserve_session_note_content(
    incoming_id: &str,
    canonical_id: &str,
    incoming_content: &str,
    local_content: &str,
) -> bool {
    // An empty alias can be a device's bootstrap note. Updates to the known
    // canonical note must allow intentional clears; CRDT clocks handle staleness.
    incoming_id != canonical_id
        && is_effectively_empty_session_note_content(incoming_content)
        && !is_effectively_empty_session_note_content(local_content)
}

#[cfg(test)]
mod session_note_content_tests {
    use super::*;

    const EMPTY: &str = r#"{"root":{"children":[{"type":"paragraph","children":[]}]}}"#;
    const CONTENT: &str = r#"{"root":{"children":[{"type":"paragraph","children":[{"type":"text","text":"Original notes"}]}]}}"#;

    #[test]
    fn canonical_note_can_be_cleared_but_empty_alias_cannot_erase_it() {
        assert!(!should_preserve_session_note_content(
            "note", "note", EMPTY, CONTENT
        ));
        assert!(should_preserve_session_note_content(
            "alias", "note", EMPTY, CONTENT
        ));
        assert!(!should_preserve_session_note_content(
            "alias", "note", CONTENT, EMPTY
        ));
    }

    #[test]
    fn clear_survives_stale_content_replay_and_stale_clears_do_not_erase_newer_edits() {
        let original =
            BTreeMap::from([("content".to_string(), Value::String(CONTENT.to_string()))]);
        let cleared = BTreeMap::from([("content".to_string(), Value::String(EMPTY.to_string()))]);
        let original_state = note_crdt::bump_fields(None, &["content"], "device", 100);
        let cleared_state =
            note_crdt::bump_fields(original_state.as_deref(), &["content"], "device", 101);
        let saved = note_crdt::merge_fields(
            &original,
            &cleared,
            original_state.as_deref(),
            cleared_state.as_deref(),
            100,
            101,
            "server",
            "device",
        );
        assert_eq!(saved.values["content"], EMPTY);
        let replayed = note_crdt::merge_fields(
            &saved.values,
            &original,
            saved.state_json.as_deref(),
            original_state.as_deref(),
            101,
            100,
            "server",
            "device",
        );
        assert_eq!(replayed.values["content"], EMPTY);

        let newer_state =
            note_crdt::bump_fields(cleared_state.as_deref(), &["content"], "device", 102);
        let stale_clear = note_crdt::merge_fields(
            &original,
            &cleared,
            newer_state.as_deref(),
            cleared_state.as_deref(),
            102,
            101,
            "server",
            "device",
        );
        assert_eq!(stale_clear.values["content"], CONTENT);
    }
}

fn is_effectively_empty_session_note_content(content: &str) -> bool {
    if content.len() > 250 {
        return false;
    }

    let Ok(json) = serde_json::from_str::<Value>(content) else {
        return false;
    };

    fn has_text(value: &Value) -> bool {
        match value {
            Value::Object(object) => {
                if object
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| !text.is_empty())
                {
                    return true;
                }
                object.values().any(has_text)
            }
            Value::Array(values) => values.iter().any(has_text),
            _ => false,
        }
    }

    !has_text(&json)
}

pub use ida_shared::types::{
    CloudPinnedResource, CloudSession, CloudSessionNote, CloudTranscription,
};

fn cloud_session_from_row(row: PgRow) -> CloudSession {
    CloudSession {
        id: row.get("id"),
        account_id: row.get("account_id"),
        vault_id: row.get("vault_id"),
        owner_email: Some(row.get("owner_email")),
        title: row.get("title"),
        slug: row.get("slug"),
        created_at: row.get("created_at"),
        ended_at: row.get("ended_at"),
        total_duration: row.get("total_duration"),
        metadata: row.get("metadata"),
        calendar_event_id: row.get("calendar_event_id"),
        calendar_event_status: row.get("calendar_event_status"),
        calendar_event_summary: row.get("calendar_event_summary"),
        calendar_event_start: row.get("calendar_event_start"),
        calendar_event_end: row.get("calendar_event_end"),
        meeting_class: row.get("meeting_class"),
        updated_at: row.get("updated_at"),
    }
}

// ============================================================================
// Organization Shared Data Types (vocabulary, acronyms)
// ============================================================================

/// Vocabulary terms shared across an organization
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OrgVocabulary {
    /// List of custom vocabulary terms (company names, product names, technical terms)
    pub terms: Vec<String>,
    /// Last updated timestamp
    pub updated_at: i64,
}

/// Acronym definition shared across an organization
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgAcronymEntry {
    /// The acronym (e.g., "QRS")
    pub acronym: String,
    /// The expansion (e.g., "Query Reporting Service")
    pub expansion: String,
    /// Who added this acronym
    pub created_by: String,
    /// When it was added/updated
    pub updated_at: i64,
}

/// Acronyms shared across an organization
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OrgAcronyms {
    /// List of acronym entries
    pub entries: Vec<OrgAcronymEntry>,
    /// Last updated timestamp for the whole set
    pub updated_at: i64,
}

/// Response for org vocabulary/acronyms sync
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgTermsSync {
    pub vocabulary: OrgVocabulary,
    pub acronyms: OrgAcronyms,
}

/// Request to update org vocabulary
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateOrgVocabularyRequest {
    pub terms: Vec<String>,
}

/// Request to update org acronyms
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateOrgAcronymsRequest {
    pub entries: Vec<OrgAcronymEntry>,
}

/// User data sync request/response
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UserDataSync {
    #[serde(default)]
    pub account_merges: Vec<ida_sync::AccountMerge>,
    pub accounts: Vec<CloudAccount>,
    pub account_notes: Vec<CloudAccountNote>,
    #[serde(default)]
    pub account_comments: Vec<CloudAccountComment>,
    #[serde(default)]
    pub account_tasks: Vec<CloudAccountTask>,
    /// Server-authored append-only audit of account stage changes.
    /// Pull-only; clients do not push these.
    #[serde(default)]
    pub account_stage_transitions: Vec<CloudAccountStageTransition>,
    #[serde(default)]
    pub sessions: Vec<CloudSession>,
    #[serde(default)]
    pub session_notes: Vec<CloudSessionNote>,
    #[serde(default)]
    pub transcriptions: Vec<CloudTranscription>,
    #[serde(default)]
    pub pinned_resources: Vec<CloudPinnedResource>,
    #[serde(default)]
    pub talk_tracks: Vec<CloudTalkTrack>,
    #[serde(default)]
    pub people: Vec<CloudPerson>,
    #[serde(default)]
    pub account_people: Vec<CloudAccountPerson>,
    #[serde(default)]
    pub session_people: Vec<CloudSessionPerson>,
    /// IDs of accounts that were deleted
    #[serde(default)]
    pub deleted_account_ids: Vec<String>,
    /// IDs of notes that were deleted
    #[serde(default)]
    pub deleted_note_ids: Vec<String>,
    #[serde(default)]
    pub deleted_comment_ids: Vec<String>,
    #[serde(default)]
    pub deleted_task_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_note_ids: Vec<String>,
    #[serde(default)]
    pub deleted_transcription_ids: Vec<String>,
    #[serde(default)]
    pub deleted_pinned_resource_ids: Vec<String>,
    #[serde(default)]
    pub deleted_talk_track_ids: Vec<String>,
    #[serde(default)]
    pub deleted_person_ids: Vec<String>,
    #[serde(default)]
    pub deleted_account_person_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_person_ids: Vec<String>,
    /// Server version timestamp for delta sync
    pub server_version: i64,
}

/// Request to push user data to cloud
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushUserDataRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub accounts: Vec<CloudAccount>,
    pub account_notes: Vec<CloudAccountNote>,
    #[serde(default)]
    pub account_comments: Vec<CloudAccountComment>,
    #[serde(default)]
    pub account_tasks: Vec<CloudAccountTask>,
    #[serde(default)]
    pub sessions: Vec<CloudSession>,
    #[serde(default)]
    pub session_notes: Vec<CloudSessionNote>,
    #[serde(default)]
    pub transcriptions: Vec<CloudTranscription>,
    #[serde(default)]
    pub pinned_resources: Vec<CloudPinnedResource>,
    #[serde(default)]
    pub people: Vec<CloudPerson>,
    #[serde(default)]
    pub account_people: Vec<CloudAccountPerson>,
    #[serde(default)]
    pub session_people: Vec<CloudSessionPerson>,
    /// Account IDs to mark as deleted in cloud
    #[serde(default)]
    pub deleted_account_ids: Vec<String>,
    /// Note IDs to mark as deleted in cloud
    #[serde(default)]
    pub deleted_note_ids: Vec<String>,
    #[serde(default)]
    pub deleted_comment_ids: Vec<String>,
    #[serde(default)]
    pub deleted_task_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_note_ids: Vec<String>,
    #[serde(default)]
    pub deleted_transcription_ids: Vec<String>,
    #[serde(default)]
    pub deleted_pinned_resource_ids: Vec<String>,
    #[serde(default)]
    pub deleted_person_ids: Vec<String>,
    #[serde(default)]
    pub deleted_account_person_ids: Vec<String>,
    #[serde(default)]
    pub deleted_session_person_ids: Vec<String>,
}

/// Talk track record for full sync
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudTalkTrack {
    pub id: String,
    pub owner_email: String,
    pub title: String,
    pub content: String,
    pub icon: Option<String>,
    pub sort_order: i32,
    pub vault_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Person record for full sync (vault-scoped identity)
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct CloudPerson {
    pub id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub is_internal: bool,
    pub internal_user_email: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub vault_id: String,
}

fn normalize_unix_seconds(value: i64) -> i64 {
    if value > 100_000_000_000 {
        value / 1000
    } else {
        value
    }
}

/// Account-person link record for full sync
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct CloudAccountPerson {
    pub id: String,
    pub account_id: String,
    pub person_id: String,
    pub override_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub vault_id: String,
}

/// Session-person link record for full sync
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct CloudSessionPerson {
    pub id: String,
    pub session_id: String,
    pub person_id: String,
    pub response_status: Option<String>,
    pub is_self: bool,
    pub attendees_omitted: bool,
    pub source_event_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub vault_id: String,
}

/// Response for the full-sync endpoint — all data for a vault in one response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FullSyncResponse {
    #[serde(default)]
    pub account_merges: Vec<ida_sync::AccountMerge>,
    pub accounts: Vec<CloudAccount>,
    pub account_notes: Vec<CloudAccountNote>,
    #[serde(default)]
    pub account_comments: Vec<CloudAccountComment>,
    #[serde(default)]
    pub account_tasks: Vec<CloudAccountTask>,
    /// Server-authored append-only audit of account stage changes.
    #[serde(default)]
    pub account_stage_transitions: Vec<CloudAccountStageTransition>,
    pub sessions: Vec<CloudSession>,
    pub session_notes: Vec<CloudSessionNote>,
    pub transcriptions: Vec<CloudTranscription>,
    pub pinned_resources: Vec<CloudPinnedResource>,
    #[serde(default)]
    pub people: Vec<CloudPerson>,
    #[serde(default)]
    pub account_people: Vec<CloudAccountPerson>,
    #[serde(default)]
    pub session_people: Vec<CloudSessionPerson>,
    pub talk_tracks: Vec<CloudTalkTrack>,
    /// Current head server_seq for delta sync resumption
    pub server_seq: i64,
}

/// Provider-neutral calendar sync work item. Google is the first provider, but
/// the table shape intentionally leaves room for Outlook or CalDAV-style sources.
#[derive(Debug, Clone)]
pub struct CalendarSyncJob {
    pub id: Uuid,
    pub owner_email: String,
    pub provider: String,
    pub calendar_id: String,
    pub vault_id: Option<String>,
    pub reason: String,
    pub attempts: i32,
}

/// User account with unified access/entitlement state.
///
/// `access_status` ∈ {`inactive`, `trialing`, `active`, `expired`, `canceled`}.
/// `access_source` ∈ {`none`, `trial`, `beta`, `paid`}.
/// `access_expires_at` is the single expiry timestamp — NULL when access doesn't expire
/// (e.g. permanent beta, active paid subscription managed by Stripe).
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub picture: Option<String>,
    pub auth_provider: String,
    pub access_status: String,
    pub access_source: String,
    pub access_expires_at: Option<i64>,
    pub trial_started_at: Option<i64>,
    pub converted_to_paid_at: Option<i64>,
    pub beta_invite_sent_at: Option<i64>,
    pub blocked: bool,
    pub is_super_admin: bool,
    pub created_at: i64,
    pub last_login_at: Option<i64>,
}

impl User {
    /// Whether the user currently has access based on their entitlement record.
    /// Does not consider super-admin or live Stripe checks — those are handled at the gate.
    pub fn has_access_at(&self, now: i64) -> bool {
        if self.blocked {
            return false;
        }

        match (self.access_source.as_str(), self.access_status.as_str()) {
            // Beta grants may be permanent. When they do have an expiry, it must
            // still be in the future.
            ("beta", "active") => self
                .access_expires_at
                .map_or(true, |expires_at| expires_at > now),
            // Every newly-created account receives one bounded, server-managed trial.
            ("trial", "trialing") => self
                .access_expires_at
                .is_some_and(|expires_at| expires_at > now),
            // Paid access (including Stripe trialing) must be bounded by the entitlement period.
            // Stripe remains the live fallback if a webhook omitted or delayed the date.
            ("paid", "active" | "trialing") => self
                .access_expires_at
                .is_some_and(|expires_at| expires_at > now),
            _ => false,
        }
    }
}

#[cfg(test)]
mod access_tests {
    use super::User;
    use uuid::Uuid;

    fn entitlement(
        access_source: &str,
        access_status: &str,
        access_expires_at: Option<i64>,
    ) -> User {
        User {
            id: Uuid::nil(),
            email: "test@example.com".to_string(),
            name: "Test User".to_string(),
            username: None,
            role: None,
            picture: None,
            auth_provider: "test".to_string(),
            access_status: access_status.to_string(),
            access_source: access_source.to_string(),
            access_expires_at,
            trial_started_at: None,
            converted_to_paid_at: None,
            beta_invite_sent_at: None,
            blocked: false,
            is_super_admin: false,
            created_at: 0,
            last_login_at: None,
        }
    }

    #[test]
    fn entitlement_requires_a_valid_source_status_pair() {
        assert!(!entitlement("none", "active", None).has_access_at(100));
        assert!(!entitlement("beta", "trialing", Some(200)).has_access_at(100));
        assert!(entitlement("trial", "trialing", Some(200)).has_access_at(100));
        assert!(!entitlement("comp", "active", None).has_access_at(100));
        assert!(!entitlement("unknown", "active", None).has_access_at(100));
    }

    #[test]
    fn permanent_access_is_limited_to_active_beta_grants() {
        assert!(entitlement("beta", "active", None).has_access_at(100));
        assert!(!entitlement("paid", "active", None).has_access_at(100));
        assert!(!entitlement("paid", "trialing", None).has_access_at(100));
    }

    #[test]
    fn bounded_entitlements_require_a_future_expiry() {
        assert!(entitlement("trial", "trialing", Some(101)).has_access_at(100));
        assert!(!entitlement("trial", "trialing", Some(100)).has_access_at(100));
        assert!(!entitlement("trial", "trialing", None).has_access_at(100));
        assert!(entitlement("paid", "trialing", Some(101)).has_access_at(100));
        assert!(entitlement("paid", "active", Some(101)).has_access_at(100));
        assert!(!entitlement("paid", "trialing", Some(100)).has_access_at(100));
        assert!(!entitlement("beta", "active", Some(99)).has_access_at(100));
    }

    #[test]
    fn blocked_users_are_always_denied() {
        let mut user = entitlement("beta", "active", None);
        user.blocked = true;
        assert!(!user.has_access_at(100));
    }
}

/// Bug report submitted from the client
#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct BugReport {
    pub id: i64,
    pub title: String,
    pub description: String,
    pub severity: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    pub created_by: String,
    pub created_at: i64,
}

pub(crate) fn slugify(name: &str) -> String {
    let slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.len() > 48 { &slug[..48] } else { &slug };
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "workspace".to_string()
    } else {
        slug.to_string()
    }
}

fn normalize_route_slug(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

pub(crate) fn normalize_account_domain(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_end_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .to_string()
}

fn account_domains_match(left: &str, right: &str) -> bool {
    // Split before normalizing: URL path removal would otherwise discard any
    // secondary domains after a URL-formatted primary domain.
    let domains = |value: &str| {
        value
            .split([',', ';', '\n'])
            .map(normalize_account_domain)
            .filter(|domain| !domain.is_empty())
            .collect::<Vec<_>>()
    };
    let left_domains = domains(left);
    let right_domains = domains(right);

    left_domains.iter().any(|left| {
        right_domains.iter().any(|right| {
            let left_prefix = left.split('.').next().unwrap_or("");
            let right_prefix = right.split('.').next().unwrap_or("");
            left == right
                || left == right_prefix
                || right == left_prefix
                || left.ends_with(&format!(".{}", right))
                || right.ends_with(&format!(".{}", left))
        })
    })
}

#[cfg(test)]
mod account_domain_tests {
    use super::account_domains_match;

    #[test]
    fn calendar_matches_every_saved_domain() {
        for separator in [", ", "; ", "\n"] {
            let stored = ["primary.com", "secondary.io", "third.co"].join(separator);
            for attendee_domain in ["primary.com", "secondary.io", "third.co"] {
                assert!(account_domains_match(attendee_domain, &stored));
            }
        }
    }

    #[test]
    fn calendar_normalizes_each_domain_before_matching() {
        let stored =
            " , HTTPS://WWW.Primary.com/about; ; https://www.Secondary.io/team\n THIRD.CO/ ";
        for attendee_domain in [
            "primary.com",
            "secondary.io",
            "third.co",
            "sales.secondary.io",
        ] {
            assert!(account_domains_match(attendee_domain, stored));
        }
    }

    #[test]
    fn calendar_identity_reconciliation_matches_overlapping_domain_lists() {
        assert!(account_domains_match(
            "primary.com, secondary.io",
            "secondary.io"
        ));
        assert!(account_domains_match(
            "primary.com, secondary.io",
            "other.org; secondary.io"
        ));
    }

    #[test]
    fn calendar_does_not_match_empty_or_unrelated_domains() {
        for attendee_domain in [
            "",
            " , ;\n",
            "unrelated.com",
            "notsecondary.io",
            "secondary.io.evil.com",
        ] {
            assert!(!account_domains_match(
                attendee_domain,
                "primary.com, secondary.io"
            ));
        }
        assert!(!account_domains_match("secondary.io", " , ;\n"));
    }

    #[test]
    fn calendar_preserves_existing_single_domain_matching() {
        for stored in [
            "secondary.io",
            "HTTPS://WWW.Secondary.io/about",
            "sales.secondary.io",
            "secondary",
        ] {
            assert!(account_domains_match("secondary.io", stored));
        }
    }
}

// ============================================================================
// Cloud Database (Postgres)
// ============================================================================

/// Cloud database for storing synced vaults and knowledge bases
#[derive(Clone)]
pub struct CloudDB {
    pool: PgPool,
}

impl CloudDB {
    /// Create a new CloudDB connection pool
    pub async fn new(database_url: &str) -> Result<Self> {
        info!("Connecting to Postgres database");

        // Append statement_timeout to prevent long-running queries from hogging connections
        // Fly's proxy can kill connections, so we want to fail fast
        let url_with_timeout = if database_url.contains('?') {
            format!("{}&options=-c%20statement_timeout%3D25000", database_url)
        } else {
            format!("{}?options=-c%20statement_timeout%3D25000", database_url)
        };

        let pool = PgPoolOptions::new()
            .max_connections(10)
            // Validate connections before use to detect stale/dead connections
            .test_before_acquire(true)
            // Close idle connections after 10 minutes to prevent stale connection errors
            .idle_timeout(std::time::Duration::from_secs(600))
            // Timeout if we can't get a connection from the pool in 30 seconds
            .acquire_timeout(std::time::Duration::from_secs(30))
            .after_connect(|conn, _meta| {
                Box::pin(async move { apply_workspace_connection_context(conn).await })
            })
            .before_acquire(|conn, _meta| {
                Box::pin(async move {
                    apply_workspace_connection_context(conn).await?;
                    Ok(true)
                })
            })
            .after_release(|conn, _meta| {
                Box::pin(async move {
                    if let Err(error) = reset_workspace_connection_context(conn).await {
                        warn!(%error, "Dropping database connection after tenant context reset failed");
                        return Ok(false);
                    }
                    Ok(true)
                })
            })
            .connect(&url_with_timeout)
            .await
            .context("Failed to connect to Postgres")?;

        let db = Self { pool };
        db.initialize_schema().await?;
        crate::public_api::initialize_schema(&db).await?;

        info!("Postgres database initialized");
        Ok(db)
    }

    /// Get a reference to the connection pool
    pub fn get_pool(&self) -> &PgPool {
        &self.pool
    }

    /// Run database work with an explicit set of authorized workspaces. Every
    /// pool checkout inside `future` is switched to the RLS-enforced runtime
    /// role and receives this identity before its transaction or statement.
    pub async fn with_workspace_context<F, T>(
        &self,
        actor_email: &str,
        workspace_ids: &[String],
        future: F,
    ) -> T
    where
        F: Future<Output = T>,
    {
        let mut workspace_ids = workspace_ids
            .iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        workspace_ids.sort();
        workspace_ids.dedup();

        WORKSPACE_DB_CONTEXT
            .scope(
                WorkspaceDbContext {
                    actor_email: actor_email.trim().to_ascii_lowercase(),
                    workspace_ids,
                },
                future,
            )
            .await
    }

    async fn generate_unique_username_handle(&self, email: &str) -> Result<String> {
        let mut connection = self.pool.acquire().await?;
        Self::generate_unique_username_on(&mut connection, email).await
    }

    async fn generate_unique_username_on(
        connection: &mut PgConnection,
        email: &str,
    ) -> Result<String> {
        let base_slug = username_slug_from_email(email);
        let mut suffix: u32 = 1;

        loop {
            let candidate = if suffix == 1 {
                format_username_handle(&base_slug, None)
            } else {
                format_username_handle(&base_slug, Some(suffix))
            };

            let existing: Option<String> =
                sqlx::query_scalar("SELECT email FROM users WHERE LOWER(username) = LOWER($1)")
                    .bind(&candidate)
                    .fetch_optional(&mut *connection)
                    .await?;

            if existing.is_none() {
                return Ok(candidate);
            }

            suffix = suffix.saturating_add(1);
            if suffix > 99_999 {
                anyhow::bail!("Failed to generate a unique username");
            }
        }
    }

    /// Ensure an invited email has a global user record before it is referenced by
    /// workspace membership or other access-control rows.
    async fn ensure_pending_user(&self, email: &str, created_at: i64) -> Result<String> {
        let mut connection = self.pool.acquire().await?;
        Self::ensure_pending_user_on(&mut connection, email, created_at).await
    }

    pub(crate) async fn ensure_pending_user_on(
        connection: &mut PgConnection,
        email: &str,
        created_at: i64,
    ) -> Result<String> {
        let normalized_email = email.trim().to_ascii_lowercase();
        if normalized_email.is_empty() {
            anyhow::bail!("Email is required");
        }

        let user_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE LOWER(email) = LOWER($1))")
                .bind(&normalized_email)
                .fetch_one(&mut *connection)
                .await?;
        if user_exists {
            return Ok(normalized_email);
        }

        let generated_username =
            Self::generate_unique_username_on(connection, &normalized_email).await?;

        sqlx::query(
            "INSERT INTO users (id, email, name, username, auth_provider, blocked, created_at, last_login_at)
             SELECT $1, $2, $2, $3, 'pending', false, $4, NULL
             WHERE NOT EXISTS (
                SELECT 1 FROM users WHERE LOWER(email) = LOWER($2)
             )
             ON CONFLICT (email) DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(&normalized_email)
        .bind(&generated_username)
        .bind(created_at)
        .execute(&mut *connection)
        .await?;

        Ok(normalized_email)
    }

    async fn initialize_schema(&self) -> Result<()> {
        // A session lock can outlive startup if the pool unlocks on a different
        // connection. Hold one transaction for the lifetime of the migration.
        // The transaction rolls back automatically on error or cancellation.
        let mut guard = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(8675309)")
            .execute(&mut *guard)
            .await?;
        self.initialize_schema_inner().await?;
        guard.commit().await?;
        Ok(())
    }

    async fn initialize_schema_inner(&self) -> Result<()> {
        sync::server::SyncStore::new(self.pool.clone())
            .migrate()
            .await?;

        // Historical fallback/backfill index. New mutations use the receipt
        // table's primary key and never scan JSON in realtime_mutations_log.
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_realtime_log_actor_mutation_seq
             ON realtime_mutations_log (
                 LOWER(email),
                 ((message::jsonb ->> 'mutation_id')),
                 server_seq DESC
             )
             WHERE (message::jsonb ->> 'mutation_id') IS NOT NULL",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS server_data_migrations (
                 name TEXT PRIMARY KEY,
                 applied_at BIGINT NOT NULL
             )",
        )
        .execute(&self.pool)
        .await?;
        let receipt_backfill_applied: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM server_data_migrations
                 WHERE name = 'realtime_mutation_receipts_v1'
             )",
        )
        .fetch_one(&self.pool)
        .await?;
        if !receipt_backfill_applied {
            let mut transaction = self.pool.begin().await?;
            sqlx::query(
                "INSERT INTO realtime_mutation_claims (email, mutation_id, claimed_at, server_seq)
                 SELECT DISTINCT ON (message::jsonb ->> 'mutation_id')
                        LOWER(email),
                        message::jsonb ->> 'mutation_id',
                        created_at,
                        server_seq
                 FROM realtime_mutations_log
                 WHERE message::jsonb ->> 'mutation_id' IS NOT NULL
                   AND BTRIM(message::jsonb ->> 'mutation_id') <> ''
                 ORDER BY message::jsonb ->> 'mutation_id', server_seq DESC
                 ON CONFLICT (mutation_id) DO UPDATE
                 SET email = EXCLUDED.email, server_seq = EXCLUDED.server_seq
                 WHERE realtime_mutation_claims.server_seq IS NULL",
            )
            .execute(&mut *transaction)
            .await?;
            sqlx::query(
                "INSERT INTO server_data_migrations (name, applied_at)
                 VALUES ('realtime_mutation_receipts_v1', $1)
                 ON CONFLICT (name) DO NOTHING",
            )
            .bind(Utc::now().timestamp_millis())
            .execute(&mut *transaction)
            .await?;
            transaction.commit().await?;
        }

        // Organizations table
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS organizations (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // User permissions
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS user_permissions (
                email TEXT NOT NULL,
                org_id TEXT NOT NULL REFERENCES organizations(id),
                can_read BOOLEAN NOT NULL DEFAULT true,
                can_write BOOLEAN NOT NULL DEFAULT false,
                can_admin BOOLEAN NOT NULL DEFAULT false,
                created_at BIGINT NOT NULL,
                PRIMARY KEY (email, org_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        // Vaults table
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vaults (
                vault_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                logo_url TEXT,
                owner_email TEXT NOT NULL,
                org_id TEXT REFERENCES organizations(id),
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted_at BIGINT,
                purge_after BIGINT,
                deleted_by TEXT,
                delete_reason TEXT
            )",
        )
        .execute(&self.pool)
        .await?;

        // Backfill/migrate tombstone columns for existing databases (idempotent).
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS deleted_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS purge_after BIGINT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS deleted_by TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS delete_reason TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS logo_url TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS fiscal_year_config TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS account_stages TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS calendar_domain_rules TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vaults ADD COLUMN IF NOT EXISTS slug TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_vaults_slug ON vaults(slug) WHERE slug IS NOT NULL AND deleted_at IS NULL",
        )
        .execute(&self.pool)
        .await
        .ok();

        // Indices for common filtering and purge queries.
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vaults_deleted_at ON vaults(deleted_at)")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vaults_purge_after ON vaults(purge_after) WHERE deleted_at IS NOT NULL",
        )
        .execute(&self.pool)
        .await
        .ok();

        // Vault member permissions (vault-scoped ACL)
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_members (
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                email TEXT NOT NULL,
                can_read BOOLEAN NOT NULL DEFAULT true,
                can_write BOOLEAN NOT NULL DEFAULT false,
                can_admin BOOLEAN NOT NULL DEFAULT false,
                created_at BIGINT NOT NULL,
                PRIMARY KEY (vault_id, email)
            )",
        )
        .execute(&self.pool)
        .await?;

        // Document chunks with embedding (stored as REAL[] since vector search happens on client)
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS document_chunks (
                id TEXT PRIMARY KEY,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                source_id TEXT NOT NULL,
                file_path TEXT NOT NULL,
                title TEXT NOT NULL,
                heading TEXT NOT NULL,
                content TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                url TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                created_by TEXT NOT NULL,
                source_type TEXT,
                source_name TEXT,
                source_url TEXT,
                embedding REAL[],
                content_hash TEXT
            )",
        )
        .execute(&self.pool)
        .await?;

        // Add content_hash column if it doesn't exist (migration for existing DBs)
        sqlx::query("ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS content_hash TEXT")
            .execute(&self.pool)
            .await
            .ok(); // Ignore error if already exists

        // Sync metadata for tracking versions and deletions
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS sync_metadata (
                chunk_id TEXT PRIMARY KEY REFERENCES document_chunks(id) ON DELETE CASCADE,
                version INTEGER NOT NULL DEFAULT 1,
                deleted BOOLEAN NOT NULL DEFAULT false,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // Organization domains
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS organization_domains (
                domain TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id),
                auto_grant_write BOOLEAN NOT NULL DEFAULT false,
                auto_discover_vaults BOOLEAN NOT NULL DEFAULT true,
                created_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "ALTER TABLE organization_domains
             ADD COLUMN IF NOT EXISTS auto_discover_vaults BOOLEAN NOT NULL DEFAULT true",
        )
        .execute(&self.pool)
        .await
        .ok();

        // Email download requests table (for mobile users)
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_download_requests (
                id SERIAL PRIMARY KEY,
                email TEXT NOT NULL,
                created_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // Durable transactional-email outbox. A unique event key makes delivery
        // idempotent across repeated client syncs, while the worker can retry
        // transient SMTP failures without delaying the write that caused them.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_notification_deliveries (
                event_key TEXT PRIMARY KEY,
                notification_type TEXT NOT NULL,
                recipient_email TEXT NOT NULL,
                payload JSONB NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at BIGINT NOT NULL,
                last_error TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                sent_at BIGINT
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_email_notification_deliveries_pending
             ON email_notification_deliveries(status, next_attempt_at)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_notification_preferences (
                email TEXT PRIMARY KEY,
                enabled BOOLEAN NOT NULL DEFAULT true,
                task_assigned BOOLEAN NOT NULL DEFAULT true,
                account_comments BOOLEAN NOT NULL DEFAULT true,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "ALTER TABLE email_notification_preferences
             ADD COLUMN IF NOT EXISTS account_comments BOOLEAN NOT NULL DEFAULT true",
        )
        .execute(&self.pool)
        .await?;

        // Admin-managed lifecycle email campaigns. Campaign content is stored
        // separately from immutable runs so admins can keep editing the next
        // send without rewriting delivery history.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_campaigns (
                id TEXT PRIMARY KEY,
                subject TEXT NOT NULL,
                preview_text TEXT NOT NULL,
                headline TEXT NOT NULL,
                body TEXT NOT NULL,
                cta_label TEXT NOT NULL,
                cta_url TEXT NOT NULL,
                updated_by TEXT NOT NULL,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_campaign_runs (
                id UUID PRIMARY KEY,
                campaign_id TEXT NOT NULL REFERENCES email_campaigns(id),
                status TEXT NOT NULL DEFAULT 'sending',
                recipient_count INTEGER NOT NULL DEFAULT 0,
                sent_count INTEGER NOT NULL DEFAULT 0,
                failed_count INTEGER NOT NULL DEFAULT 0,
                created_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                completed_at BIGINT
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_email_campaign_one_active_run
             ON email_campaign_runs(campaign_id) WHERE status = 'sending'",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS email_campaign_deliveries (
                run_id UUID NOT NULL REFERENCES email_campaign_runs(id) ON DELETE CASCADE,
                recipient_email TEXT NOT NULL,
                status TEXT NOT NULL,
                error TEXT,
                sent_at BIGINT,
                PRIMARY KEY (run_id, recipient_email)
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS marketing_email_contacts (
                email TEXT PRIMARY KEY,
                unsubscribe_token UUID NOT NULL UNIQUE,
                opted_out_at BIGINT
            )",
        )
        .execute(&self.pool)
        .await?;

        // Create indices
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_chunks_vault ON document_chunks(vault_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_chunks_source ON document_chunks(source_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_chunks_updated ON document_chunks(updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_chunks_hash ON document_chunks(vault_id, content_hash)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_metadata(updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_sync_deleted ON sync_metadata(deleted, updated_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_permissions_email ON user_permissions(email)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vaults_owner ON vaults(owner_email)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vaults_org ON vaults(org_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_members_email ON vault_members(LOWER(email))",
        )
        .execute(&self.pool)
        .await?;

        // Users table - core user accounts with access control
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS users (
                id UUID PRIMARY KEY,
                email TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                username TEXT,
                role TEXT,
                picture TEXT,
                auth_provider TEXT NOT NULL,
                blocked BOOLEAN NOT NULL DEFAULT false,
                is_super_admin BOOLEAN NOT NULL DEFAULT false,
                created_at BIGINT NOT NULL,
                last_login_at BIGINT,
                access_status TEXT NOT NULL DEFAULT 'inactive',
                access_source TEXT NOT NULL DEFAULT 'none',
                access_expires_at BIGINT,
                trial_started_at BIGINT,
                converted_to_paid_at BIGINT
            )",
        )
        .execute(&self.pool)
        .await?;

        // Migration: add is_super_admin column if it doesn't exist
        sqlx::query(
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_super_admin BOOLEAN NOT NULL DEFAULT false"
        )
        .execute(&self.pool)
        .await
        .ok();

        // Migration: add name and picture columns if they don't exist
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS picture TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("UPDATE users SET name = email WHERE name IS NULL")
            .execute(&self.pool)
            .await
            .ok();

        // Migration: add beta_invite_sent_at column if it doesn't exist
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_invite_sent_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();

        // Unified entitlement columns. Legacy beta columns are migrated and removed in
        // migrations.rs after these columns exist.
        // access_status: 'inactive' | 'trialing' | 'active' | 'expired' | 'canceled'
        // access_source: 'none' | 'trial' | 'beta' | 'paid'
        sqlx::query(
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS access_status TEXT NOT NULL DEFAULT 'inactive'",
        )
        .execute(&self.pool)
        .await
        .ok();
        sqlx::query(
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS access_source TEXT NOT NULL DEFAULT 'none'",
        )
        .execute(&self.pool)
        .await
        .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS access_expires_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_started_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE users ADD COLUMN IF NOT EXISTS converted_to_paid_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci_unique
             ON users (LOWER(username))
             WHERE username IS NOT NULL AND BTRIM(username) <> ''",
        )
        .execute(&self.pool)
        .await?;

        // Stripe customers table
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS stripe_customers (
                email TEXT PRIMARY KEY,
                customer_id TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // Stripe webhook idempotency. Stripe retries webhooks on non-2xx and at-least-once;
        // we record every event_id we've successfully processed and skip duplicates.
        // received_at lets us age out old rows out-of-band if the table ever grows.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS stripe_webhook_events (
                event_id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                received_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // Bug reports table
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS bug_reports (
                id BIGSERIAL PRIMARY KEY,
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                severity TEXT NOT NULL DEFAULT 'medium',
                status TEXT NOT NULL DEFAULT 'open',
                app_version TEXT,
                context TEXT,
                created_by TEXT NOT NULL REFERENCES users(email),
                created_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_bug_reports_status_created_at ON bug_reports(status, created_at DESC)"
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
                        "DO $$
                         BEGIN
                             IF to_regclass('public.vault_accounts') IS NULL AND to_regclass('public.user_accounts') IS NOT NULL THEN
                                 ALTER TABLE user_accounts RENAME TO vault_accounts;
                             END IF;
                             IF to_regclass('public.vault_account_notes') IS NULL AND to_regclass('public.user_account_notes') IS NOT NULL THEN
                                 ALTER TABLE user_account_notes RENAME TO vault_account_notes;
                             END IF;
                             IF to_regclass('public.vault_sessions') IS NULL AND to_regclass('public.user_sessions') IS NOT NULL THEN
                                 ALTER TABLE user_sessions RENAME TO vault_sessions;
                             END IF;
                             IF to_regclass('public.vault_session_notes') IS NULL AND to_regclass('public.user_session_notes') IS NOT NULL THEN
                                 ALTER TABLE user_session_notes RENAME TO vault_session_notes;
                             END IF;
                             IF to_regclass('public.vault_transcriptions') IS NULL AND to_regclass('public.user_transcriptions') IS NOT NULL THEN
                                 ALTER TABLE user_transcriptions RENAME TO vault_transcriptions;
                             END IF;
                             IF to_regclass('public.vault_pinned_resources') IS NULL AND to_regclass('public.user_pinned_resources') IS NOT NULL THEN
                                 ALTER TABLE user_pinned_resources RENAME TO vault_pinned_resources;
                             END IF;
                             IF to_regclass('public.vault_talk_tracks') IS NULL AND to_regclass('public.user_talk_tracks') IS NOT NULL THEN
                                 ALTER TABLE user_talk_tracks RENAME TO vault_talk_tracks;
                             END IF;
                         END $$",
                )
                .execute(&self.pool)
                .await?;

        sqlx::query(
                        "DO $$
                         BEGIN
                             IF to_regclass('public.idx_user_accounts_owner') IS NOT NULL AND to_regclass('public.idx_vault_accounts_owner') IS NULL THEN
                                 ALTER INDEX idx_user_accounts_owner RENAME TO idx_vault_accounts_owner;
                             END IF;
                             IF to_regclass('public.idx_user_accounts_updated') IS NOT NULL AND to_regclass('public.idx_vault_accounts_updated') IS NULL THEN
                                 ALTER INDEX idx_user_accounts_updated RENAME TO idx_vault_accounts_updated;
                             END IF;
                             IF to_regclass('public.idx_user_accounts_vault') IS NOT NULL AND to_regclass('public.idx_vault_accounts_vault') IS NULL THEN
                                 ALTER INDEX idx_user_accounts_vault RENAME TO idx_vault_accounts_vault;
                             END IF;
                             IF to_regclass('public.idx_user_accounts_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_accounts_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_accounts_vault_updated RENAME TO idx_vault_accounts_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_accounts_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_accounts_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_accounts_id_vault RENAME TO ux_vault_accounts_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_account_notes_owner') IS NOT NULL AND to_regclass('public.idx_vault_account_notes_owner') IS NULL THEN
                                 ALTER INDEX idx_user_account_notes_owner RENAME TO idx_vault_account_notes_owner;
                             END IF;
                             IF to_regclass('public.idx_user_account_notes_account') IS NOT NULL AND to_regclass('public.idx_vault_account_notes_account') IS NULL THEN
                                 ALTER INDEX idx_user_account_notes_account RENAME TO idx_vault_account_notes_account;
                             END IF;
                             IF to_regclass('public.idx_user_account_notes_updated') IS NOT NULL AND to_regclass('public.idx_vault_account_notes_updated') IS NULL THEN
                                 ALTER INDEX idx_user_account_notes_updated RENAME TO idx_vault_account_notes_updated;
                             END IF;
                             IF to_regclass('public.idx_user_account_notes_vault') IS NOT NULL AND to_regclass('public.idx_vault_account_notes_vault') IS NULL THEN
                                 ALTER INDEX idx_user_account_notes_vault RENAME TO idx_vault_account_notes_vault;
                             END IF;
                             IF to_regclass('public.idx_user_account_notes_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_account_notes_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_account_notes_vault_updated RENAME TO idx_vault_account_notes_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_account_notes_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_account_notes_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_account_notes_id_vault RENAME TO ux_vault_account_notes_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_sessions_owner') IS NOT NULL AND to_regclass('public.idx_vault_sessions_owner') IS NULL THEN
                                 ALTER INDEX idx_user_sessions_owner RENAME TO idx_vault_sessions_owner;
                             END IF;
                             IF to_regclass('public.idx_user_sessions_account') IS NOT NULL AND to_regclass('public.idx_vault_sessions_account') IS NULL THEN
                                 ALTER INDEX idx_user_sessions_account RENAME TO idx_vault_sessions_account;
                             END IF;
                             IF to_regclass('public.idx_user_sessions_updated') IS NOT NULL AND to_regclass('public.idx_vault_sessions_updated') IS NULL THEN
                                 ALTER INDEX idx_user_sessions_updated RENAME TO idx_vault_sessions_updated;
                             END IF;
                             IF to_regclass('public.idx_user_sessions_vault') IS NOT NULL AND to_regclass('public.idx_vault_sessions_vault') IS NULL THEN
                                 ALTER INDEX idx_user_sessions_vault RENAME TO idx_vault_sessions_vault;
                             END IF;
                             IF to_regclass('public.idx_user_sessions_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_sessions_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_sessions_vault_updated RENAME TO idx_vault_sessions_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_sessions_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_sessions_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_sessions_id_vault RENAME TO ux_vault_sessions_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_session_notes_owner') IS NOT NULL AND to_regclass('public.idx_vault_session_notes_owner') IS NULL THEN
                                 ALTER INDEX idx_user_session_notes_owner RENAME TO idx_vault_session_notes_owner;
                             END IF;
                             IF to_regclass('public.idx_user_session_notes_session') IS NOT NULL AND to_regclass('public.idx_vault_session_notes_session') IS NULL THEN
                                 ALTER INDEX idx_user_session_notes_session RENAME TO idx_vault_session_notes_session;
                             END IF;
                             IF to_regclass('public.idx_user_session_notes_updated') IS NOT NULL AND to_regclass('public.idx_vault_session_notes_updated') IS NULL THEN
                                 ALTER INDEX idx_user_session_notes_updated RENAME TO idx_vault_session_notes_updated;
                             END IF;
                             IF to_regclass('public.idx_user_session_notes_vault') IS NOT NULL AND to_regclass('public.idx_vault_session_notes_vault') IS NULL THEN
                                 ALTER INDEX idx_user_session_notes_vault RENAME TO idx_vault_session_notes_vault;
                             END IF;
                             IF to_regclass('public.idx_user_session_notes_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_session_notes_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_session_notes_vault_updated RENAME TO idx_vault_session_notes_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_session_notes_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_session_notes_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_session_notes_id_vault RENAME TO ux_vault_session_notes_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_transcriptions_owner') IS NOT NULL AND to_regclass('public.idx_vault_transcriptions_owner') IS NULL THEN
                                 ALTER INDEX idx_user_transcriptions_owner RENAME TO idx_vault_transcriptions_owner;
                             END IF;
                             IF to_regclass('public.idx_user_transcriptions_session') IS NOT NULL AND to_regclass('public.idx_vault_transcriptions_session') IS NULL THEN
                                 ALTER INDEX idx_user_transcriptions_session RENAME TO idx_vault_transcriptions_session;
                             END IF;
                             IF to_regclass('public.idx_user_transcriptions_updated') IS NOT NULL AND to_regclass('public.idx_vault_transcriptions_updated') IS NULL THEN
                                 ALTER INDEX idx_user_transcriptions_updated RENAME TO idx_vault_transcriptions_updated;
                             END IF;
                             IF to_regclass('public.idx_user_transcriptions_vault') IS NOT NULL AND to_regclass('public.idx_vault_transcriptions_vault') IS NULL THEN
                                 ALTER INDEX idx_user_transcriptions_vault RENAME TO idx_vault_transcriptions_vault;
                             END IF;
                             IF to_regclass('public.idx_user_transcriptions_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_transcriptions_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_transcriptions_vault_updated RENAME TO idx_vault_transcriptions_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_transcriptions_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_transcriptions_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_transcriptions_id_vault RENAME TO ux_vault_transcriptions_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_pinned_resources_owner') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_owner') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_owner RENAME TO idx_vault_pinned_resources_owner;
                             END IF;
                             IF to_regclass('public.idx_user_pinned_resources_session') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_session') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_session RENAME TO idx_vault_pinned_resources_session;
                             END IF;
                             IF to_regclass('public.idx_user_pinned_resources_account') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_account') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_account RENAME TO idx_vault_pinned_resources_account;
                             END IF;
                             IF to_regclass('public.idx_user_pinned_resources_updated') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_updated') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_updated RENAME TO idx_vault_pinned_resources_updated;
                             END IF;
                             IF to_regclass('public.idx_user_pinned_resources_vault') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_vault') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_vault RENAME TO idx_vault_pinned_resources_vault;
                             END IF;
                             IF to_regclass('public.idx_user_pinned_resources_vault_updated') IS NOT NULL AND to_regclass('public.idx_vault_pinned_resources_vault_updated') IS NULL THEN
                                 ALTER INDEX idx_user_pinned_resources_vault_updated RENAME TO idx_vault_pinned_resources_vault_updated;
                             END IF;
                             IF to_regclass('public.ux_user_pinned_resources_id_vault') IS NOT NULL AND to_regclass('public.ux_vault_pinned_resources_id_vault') IS NULL THEN
                                 ALTER INDEX ux_user_pinned_resources_id_vault RENAME TO ux_vault_pinned_resources_id_vault;
                             END IF;

                             IF to_regclass('public.idx_user_talk_tracks_owner') IS NOT NULL AND to_regclass('public.idx_vault_talk_tracks_owner') IS NULL THEN
                                 ALTER INDEX idx_user_talk_tracks_owner RENAME TO idx_vault_talk_tracks_owner;
                             END IF;
                             IF to_regclass('public.idx_user_talk_tracks_vault') IS NOT NULL AND to_regclass('public.idx_vault_talk_tracks_vault') IS NULL THEN
                                 ALTER INDEX idx_user_talk_tracks_vault RENAME TO idx_vault_talk_tracks_vault;
                             END IF;

                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_accounts_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_accounts_pkey') THEN
                                 ALTER TABLE vault_accounts RENAME CONSTRAINT user_accounts_pkey TO vault_accounts_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_account_notes_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_account_notes_pkey') THEN
                                 ALTER TABLE vault_account_notes RENAME CONSTRAINT user_account_notes_pkey TO vault_account_notes_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_sessions_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_sessions_pkey') THEN
                                 ALTER TABLE vault_sessions RENAME CONSTRAINT user_sessions_pkey TO vault_sessions_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_session_notes_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_session_notes_pkey') THEN
                                 ALTER TABLE vault_session_notes RENAME CONSTRAINT user_session_notes_pkey TO vault_session_notes_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_transcriptions_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_transcriptions_pkey') THEN
                                 ALTER TABLE vault_transcriptions RENAME CONSTRAINT user_transcriptions_pkey TO vault_transcriptions_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_pinned_resources_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_pinned_resources_pkey') THEN
                                 ALTER TABLE vault_pinned_resources RENAME CONSTRAINT user_pinned_resources_pkey TO vault_pinned_resources_pkey;
                             END IF;
                             IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_talk_tracks_pkey')
                                    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vault_talk_tracks_pkey') THEN
                                 ALTER TABLE vault_talk_tracks RENAME CONSTRAINT user_talk_tracks_pkey TO vault_talk_tracks_pkey;
                             END IF;
                         END $$",
                )
                .execute(&self.pool)
                .await?;

        // User accounts table - CRM accounts synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_accounts (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                domain TEXT,
                industry TEXT,
                stage TEXT,
                disqualified_reason TEXT,
                estimated_deal_size BIGINT,
                priority TEXT,
                people_overrides TEXT,
                custom_properties TEXT,
                assignees TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS assignees TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS people_overrides TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS custom_properties TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS slug TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_accounts ADD COLUMN IF NOT EXISTS priority TEXT")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_accounts_owner ON vault_accounts(owner_email)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_accounts_updated ON vault_accounts(owner_email, updated_at)")
            .execute(&self.pool).await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_accounts_vault ON vault_accounts(vault_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_accounts_vault_updated ON vault_accounts(vault_id, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_accounts_id_vault ON vault_accounts(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_accounts_slug_vault ON vault_accounts(slug, vault_id) WHERE slug IS NOT NULL AND vault_id IS NOT NULL AND deleted = false")
            .execute(&self.pool)
            .await?;

        // User account notes table - notes synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_notes (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT NOT NULL,
                title TEXT,
                content TEXT NOT NULL,
                crdt_state JSONB,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE vault_account_notes ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_account_notes ADD COLUMN IF NOT EXISTS crdt_state JSONB")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_account_notes_owner ON vault_account_notes(owner_email)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_account_notes_account ON vault_account_notes(owner_email, account_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_account_notes_updated ON vault_account_notes(owner_email, updated_at)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_account_notes_vault ON vault_account_notes(vault_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_account_notes_vault_updated ON vault_account_notes(vault_id, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_account_notes_id_vault ON vault_account_notes(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;

        // User account comments table - threaded comments synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_comments (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT NOT NULL,
                parent_id TEXT,
                author_email TEXT,
                content TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_comments_owner ON vault_account_comments(owner_email)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_comments_account ON vault_account_comments(owner_email, account_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_comments_updated ON vault_account_comments(owner_email, updated_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_comments_vault ON vault_account_comments(vault_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_comments_vault_updated ON vault_account_comments(vault_id, updated_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_account_comments_id_vault ON vault_account_comments(id, vault_id) WHERE vault_id IS NOT NULL",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_comment_imports (
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                source_account_id TEXT NOT NULL,
                source_event_id TEXT NOT NULL,
                source_date TEXT NOT NULL,
                account_id TEXT NOT NULL,
                comment_id TEXT NOT NULL,
                author_email TEXT NOT NULL,
                content_sha256 TEXT NOT NULL,
                actor_email TEXT NOT NULL,
                imported_at BIGINT NOT NULL,
                PRIMARY KEY (vault_id, source_account_id, source_event_id),
                UNIQUE (vault_id, comment_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        // User account tasks table - first-class task records synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_tasks (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT NOT NULL,
                title TEXT NOT NULL,
                details TEXT,
                due_date TEXT,
                status TEXT NOT NULL DEFAULT 'todo',
                completed BOOLEAN NOT NULL DEFAULT false,
                assignees TEXT,
                crdt_state JSONB,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE vault_account_tasks ADD COLUMN IF NOT EXISTS assignees TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_account_tasks ADD COLUMN IF NOT EXISTS crdt_state JSONB")
            .execute(&self.pool)
            .await
            .ok();
        // Allow tasks without an associated account
        sqlx::query("ALTER TABLE vault_account_tasks ALTER COLUMN account_id DROP NOT NULL")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_tasks_owner ON vault_account_tasks(owner_email)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_tasks_account ON vault_account_tasks(owner_email, account_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_tasks_updated ON vault_account_tasks(owner_email, updated_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_tasks_vault ON vault_account_tasks(vault_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_tasks_vault_updated ON vault_account_tasks(vault_id, updated_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_account_tasks_id_vault ON vault_account_tasks(id, vault_id) WHERE vault_id IS NOT NULL",
        )
        .execute(&self.pool)
        .await?;

        // Append-only audit of account stage changes. Server-authored: rows are
        // inserted automatically when upsert_account observes a stage change.
        // Clients never push to this table.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_stage_transitions (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT NOT NULL,
                from_stage TEXT,
                to_stage TEXT,
                transitioned_at BIGINT NOT NULL,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_stage_transitions_account \
             ON vault_account_stage_transitions(owner_email, account_id, transitioned_at)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_stage_transitions_vault_updated \
             ON vault_account_stage_transitions(vault_id, transitioned_at)",
        )
        .execute(&self.pool)
        .await?;

        // User sessions table - meeting/call records synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_sessions (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT,
                title TEXT,
                created_at BIGINT NOT NULL,
                ended_at BIGINT,
                total_duration BIGINT,
                metadata TEXT,
                calendar_event_id TEXT,
                calendar_event_status TEXT,
                calendar_event_summary TEXT,
                calendar_event_start TEXT,
                calendar_event_end TEXT,
                meeting_class TEXT,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_sessions_owner ON vault_sessions(owner_email)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_sessions_account ON vault_sessions(owner_email, account_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_sessions_updated ON vault_sessions(owner_email, updated_at)")
            .execute(&self.pool).await?;

        // Add vault_id column for vault-scoped session sync (migration for existing DBs)
        sqlx::query("ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS calendar_event_end TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS meeting_class TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query(
            "ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS calendar_event_status TEXT",
        )
        .execute(&self.pool)
        .await
        .ok();
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_sessions_vault ON vault_sessions(vault_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_sessions_vault_updated ON vault_sessions(vault_id, updated_at)")
            .execute(&self.pool).await?;

        // Migration: older datasets can contain duplicate (id, vault_id) rows.
        // Keep the most recently updated row so unique index creation does not fail.
        sqlx::query(
            "WITH ranked AS (
                SELECT ctid,
                       ROW_NUMBER() OVER (
                           PARTITION BY id, vault_id
                           ORDER BY updated_at DESC NULLS LAST,
                                    created_at DESC NULLS LAST,
                                    owner_email DESC
                       ) AS rn
                FROM vault_sessions
                WHERE vault_id IS NOT NULL
            )
            DELETE FROM vault_sessions v
            USING ranked r
            WHERE v.ctid = r.ctid
              AND r.rn > 1",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_sessions_id_vault ON vault_sessions(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;

        // Migration: add slug column for human-readable session URLs
        sqlx::query("ALTER TABLE vault_sessions ADD COLUMN IF NOT EXISTS slug TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_sessions_slug ON vault_sessions(vault_id, owner_email, slug) WHERE slug IS NOT NULL")
            .execute(&self.pool)
            .await?;

        // Migration: enforce 1:1 calendar_event_id -> session per owner.
        // Canonicalize duplicates by keeping the most recently updated session and rewriting
        // dependent tables to point at the canonical session id.
        sqlx::query(
            "DO $$
             BEGIN
               IF to_regclass('public.vault_session_notes') IS NOT NULL THEN
                 WITH ranked AS (
                   SELECT owner_email, calendar_event_id, id,
                          FIRST_VALUE(id) OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS canonical_id,
                          ROW_NUMBER() OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS rn
                   FROM vault_sessions WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''
                 ), dupes AS (
                   SELECT owner_email, calendar_event_id, id AS duplicate_id, canonical_id FROM ranked WHERE rn > 1
                 )
                 UPDATE vault_session_notes n SET session_id = d.canonical_id FROM dupes d WHERE n.owner_email = d.owner_email AND n.session_id = d.duplicate_id;
               END IF;

               IF to_regclass('public.vault_transcriptions') IS NOT NULL THEN
                 WITH ranked AS (
                   SELECT owner_email, calendar_event_id, id,
                          FIRST_VALUE(id) OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS canonical_id,
                          ROW_NUMBER() OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS rn
                   FROM vault_sessions WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''
                 ), dupes AS (
                   SELECT owner_email, calendar_event_id, id AS duplicate_id, canonical_id FROM ranked WHERE rn > 1
                 )
                 UPDATE vault_transcriptions t SET session_id = d.canonical_id FROM dupes d WHERE t.owner_email = d.owner_email AND t.session_id = d.duplicate_id;
               END IF;

               IF to_regclass('public.vault_pinned_resources') IS NOT NULL THEN
                 WITH ranked AS (
                   SELECT owner_email, calendar_event_id, id,
                          FIRST_VALUE(id) OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS canonical_id,
                          ROW_NUMBER() OVER (PARTITION BY owner_email, calendar_event_id ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC) AS rn
                   FROM vault_sessions WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''
                 ), dupes AS (
                   SELECT owner_email, calendar_event_id, id AS duplicate_id, canonical_id FROM ranked WHERE rn > 1
                 )
                 UPDATE vault_pinned_resources r SET session_id = d.canonical_id FROM dupes d WHERE r.owner_email = d.owner_email AND r.session_id = d.duplicate_id;
               END IF;
             END $$",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "WITH ranked AS (
                SELECT ctid,
                       ROW_NUMBER() OVER (
                           PARTITION BY vault_id, owner_email, calendar_event_id
                           ORDER BY updated_at DESC NULLS LAST,
                                    created_at DESC NULLS LAST,
                                    id DESC
                       ) AS rn
                FROM vault_sessions
                WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''
            )
            DELETE FROM vault_sessions v
            USING ranked r
            WHERE v.ctid = r.ctid
              AND r.rn > 1",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("DROP INDEX IF EXISTS ux_vault_sessions_owner_calendar_event")
            .execute(&self.pool)
            .await?;

        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_sessions_vault_owner_calendar_event
             ON vault_sessions(vault_id, owner_email, calendar_event_id)
             WHERE calendar_event_id IS NOT NULL AND calendar_event_id <> ''",
        )
        .execute(&self.pool)
        .await?;

        // User session notes table - notes tied to sessions, synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_session_notes (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                session_id TEXT,
                title TEXT,
                content TEXT NOT NULL,
                crdt_state JSONB,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE vault_session_notes ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_session_notes ADD COLUMN IF NOT EXISTS crdt_state JSONB")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_session_notes_owner ON vault_session_notes(owner_email)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_session_notes_session ON vault_session_notes(owner_email, session_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_session_notes_updated ON vault_session_notes(owner_email, updated_at)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_session_notes_vault ON vault_session_notes(vault_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_session_notes_vault_updated ON vault_session_notes(vault_id, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_session_notes_id_vault ON vault_session_notes(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;
        // Migration: enforce one note per (vault_id, session_id).
        // Keep the row with the most content characters; break ties by recency.
        sqlx::query(
            "WITH ranked AS (
                SELECT ctid,
                       ROW_NUMBER() OVER (
                           PARTITION BY vault_id, session_id
                           ORDER BY length(COALESCE(content, '')) DESC,
                                    updated_at DESC NULLS LAST,
                                    created_at DESC NULLS LAST,
                                    id DESC
                       ) AS rn
                FROM vault_session_notes
                                WHERE vault_id IS NOT NULL
                  AND session_id IS NOT NULL
                  AND btrim(session_id) <> ''
            )
            DELETE FROM vault_session_notes n
            USING ranked r
            WHERE n.ctid = r.ctid
              AND r.rn > 1",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("DROP INDEX IF EXISTS ux_vault_session_notes_vault_session_active")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_session_notes_vault_session
             ON vault_session_notes(vault_id, session_id)
                         WHERE session_id IS NOT NULL
               AND btrim(session_id) <> ''",
        )
        .execute(&self.pool)
        .await?;

        // User transcriptions table - audio transcriptions synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_transcriptions (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                session_id TEXT NOT NULL,
                speaker TEXT NOT NULL,
                content TEXT NOT NULL,
                timestamp BIGINT NOT NULL,
                updated_at BIGINT,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        // Migration: ensure updated_at exists (older DBs)
        sqlx::query("ALTER TABLE vault_transcriptions ADD COLUMN IF NOT EXISTS updated_at BIGINT")
            .execute(&self.pool)
            .await
            .ok();
        sqlx::query("ALTER TABLE vault_transcriptions ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        // Backfill updated_at from timestamp
        sqlx::query(
            "UPDATE vault_transcriptions SET updated_at = timestamp WHERE updated_at IS NULL",
        )
        .execute(&self.pool)
        .await
        .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_transcriptions_owner ON vault_transcriptions(owner_email)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_transcriptions_session ON vault_transcriptions(owner_email, session_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_transcriptions_updated ON vault_transcriptions(owner_email, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_transcriptions_vault ON vault_transcriptions(vault_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_transcriptions_vault_updated ON vault_transcriptions(vault_id, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_transcriptions_id_vault ON vault_transcriptions(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;

        // Workspace integration credentials are encrypted by the server before
        // persistence. Secret material is never returned through sync APIs.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_integrations (
                vault_id TEXT PRIMARY KEY REFERENCES vaults(vault_id) ON DELETE CASCADE,
                auth_type TEXT NOT NULL DEFAULT 'manual',
                access_key_ciphertext BYTEA,
                access_key_secret_ciphertext BYTEA,
                access_key_last_four TEXT,
                oauth_access_token_ciphertext BYTEA,
                oauth_refresh_token_ciphertext BYTEA,
                oauth_access_token_expires_at BIGINT,
                oauth_scope TEXT,
                api_base_url TEXT NOT NULL,
                gong_workspace_id TEXT,
                enabled BOOLEAN NOT NULL DEFAULT true,
                configured_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                last_tested_at BIGINT,
                last_test_succeeded BOOLEAN,
                last_test_error TEXT
            )",
        )
        .execute(&self.pool)
        .await?;
        // Upgrade workspaces created before Gong OAuth was available. Manual
        // credentials remain valid; OAuth connections use the same row and
        // importer with a different encrypted authentication method.
        sqlx::query(
            "ALTER TABLE gong_integrations
                ADD COLUMN IF NOT EXISTS auth_type TEXT NOT NULL DEFAULT 'manual',
                ADD COLUMN IF NOT EXISTS oauth_access_token_ciphertext BYTEA,
                ADD COLUMN IF NOT EXISTS oauth_refresh_token_ciphertext BYTEA,
                ADD COLUMN IF NOT EXISTS oauth_access_token_expires_at BIGINT,
                ADD COLUMN IF NOT EXISTS oauth_scope TEXT",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "ALTER TABLE gong_integrations
                ALTER COLUMN access_key_ciphertext DROP NOT NULL,
                ALTER COLUMN access_key_secret_ciphertext DROP NOT NULL,
                ALTER COLUMN access_key_last_four DROP NOT NULL",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "ALTER TABLE gong_integrations
                DROP CONSTRAINT IF EXISTS gong_integrations_auth_type_check",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "ALTER TABLE gong_integrations
                ADD CONSTRAINT gong_integrations_auth_type_check
                CHECK (auth_type IN ('manual', 'oauth'))",
        )
        .execute(&self.pool)
        .await?;

        // Discovery metadata is shared across account checks, but never synced
        // to clients. A connection generation prevents reuse after reconnecting
        // to another Gong tenant; normal OAuth token rotation preserves it.
        sqlx::query(
            "ALTER TABLE gong_integrations
             ADD COLUMN IF NOT EXISTS discovery_generation TEXT NOT NULL
             DEFAULT gen_random_uuid()::text",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_discovery_windows (
                vault_id TEXT NOT NULL REFERENCES gong_integrations(vault_id) ON DELETE CASCADE,
                scope_key TEXT NOT NULL,
                window_from BIGINT NOT NULL,
                window_to BIGINT NOT NULL,
                fetched_at BIGINT NOT NULL,
                calls_json TEXT NOT NULL,
                PRIMARY KEY (vault_id, scope_key, window_from)
            )",
        )
        .execute(&self.pool)
        .await?;

        // OAuth state is server-generated, single-use, short-lived, and bound
        // to both the initiating workspace and admin. Only its SHA-256 digest
        // is persisted, so a database read cannot replay an authorization.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_oauth_states (
                state_hash TEXT PRIMARY KEY,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                initiated_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                expires_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_gong_oauth_states_expiry
             ON gong_oauth_states(expires_at)",
        )
        .execute(&self.pool)
        .await?;

        // Gong imports are server-owned integration records. The transcript text
        // itself lives in vault_transcriptions so existing sync/read paths work
        // without a second transcript model.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_sync_state (
                vault_id TEXT PRIMARY KEY REFERENCES vaults(vault_id) ON DELETE CASCADE,
                status TEXT NOT NULL DEFAULT 'idle',
                last_synced_from BIGINT,
                last_synced_to BIGINT,
                started_at BIGINT,
                completed_at BIGINT,
                last_error TEXT,
                calls_imported BIGINT NOT NULL DEFAULT 0,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_calls (
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                gong_call_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                account_id TEXT,
                gong_url TEXT,
                title TEXT,
                started_at BIGINT NOT NULL,
                duration BIGINT,
                calendar_event_id TEXT,
                imported_by TEXT NOT NULL,
                transcript_hash TEXT,
                transcript_segment_count BIGINT NOT NULL DEFAULT 0,
                last_imported_at BIGINT NOT NULL,
                PRIMARY KEY (vault_id, gong_call_id)
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_gong_calls_session ON gong_calls(vault_id, session_id)",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_gong_calls_account ON gong_calls(vault_id, account_id)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE TABLE IF NOT EXISTS gong_transcript_segments (
                vault_id TEXT NOT NULL,
                gong_call_id TEXT NOT NULL,
                transcription_id TEXT NOT NULL,
                PRIMARY KEY (vault_id, gong_call_id, transcription_id),
                FOREIGN KEY (vault_id, gong_call_id)
                    REFERENCES gong_calls(vault_id, gong_call_id) ON DELETE CASCADE
            )",
        )
        .execute(&self.pool)
        .await?;

        // User pinned resources table - pinned items synced across devices
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_pinned_resources (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                session_id TEXT,
                account_id TEXT,
                resource_type TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                url TEXT,
                timestamp BIGINT NOT NULL,
                updated_at BIGINT,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;

        // Migration: ensure updated_at exists (older DBs)
        sqlx::query(
            "ALTER TABLE vault_pinned_resources ADD COLUMN IF NOT EXISTS updated_at BIGINT",
        )
        .execute(&self.pool)
        .await
        .ok();
        sqlx::query("ALTER TABLE vault_pinned_resources ADD COLUMN IF NOT EXISTS vault_id TEXT")
            .execute(&self.pool)
            .await
            .ok();
        // Backfill updated_at from timestamp
        sqlx::query(
            "UPDATE vault_pinned_resources SET updated_at = timestamp WHERE updated_at IS NULL",
        )
        .execute(&self.pool)
        .await
        .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_owner ON vault_pinned_resources(owner_email)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_session ON vault_pinned_resources(owner_email, session_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_account ON vault_pinned_resources(owner_email, account_id)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_updated ON vault_pinned_resources(owner_email, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_vault ON vault_pinned_resources(vault_id)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_pinned_resources_vault_updated ON vault_pinned_resources(vault_id, updated_at)")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_pinned_resources_id_vault ON vault_pinned_resources(id, vault_id) WHERE vault_id IS NOT NULL")
            .execute(&self.pool)
            .await?;

        // Talk tracks table - reusable scripts/templates
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_talk_tracks (
                id TEXT NOT NULL,
                owner_email TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                icon TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                crdt_state JSONB,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, owner_email)
            )",
        )
        .execute(&self.pool)
        .await?;
        sqlx::query("ALTER TABLE vault_talk_tracks ADD COLUMN IF NOT EXISTS crdt_state JSONB")
            .execute(&self.pool)
            .await
            .ok();

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_talk_tracks_owner ON vault_talk_tracks(owner_email)")
            .execute(&self.pool).await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_talk_tracks_vault ON vault_talk_tracks(owner_email, vault_id)")
            .execute(&self.pool).await?;

        // Workspace-scoped share and speaker assignment relationships.
        // Use advisory lock to avoid concurrent CREATE TABLE type races in parallel startups.
        sqlx::query(
            "DO $$
             BEGIN
                 PERFORM pg_advisory_lock(972316540551);
                 BEGIN
                     CREATE TABLE IF NOT EXISTS account_shares (
                         account_id TEXT NOT NULL,
                         vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                         shared_with_email TEXT NOT NULL,
                         created_by TEXT NOT NULL,
                         created_at BIGINT NOT NULL,
                         PRIMARY KEY (account_id, vault_id, shared_with_email)
                     );
                     CREATE TABLE IF NOT EXISTS session_shares (
                         session_id TEXT NOT NULL,
                         vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                         shared_with_email TEXT NOT NULL,
                         created_by TEXT NOT NULL,
                         created_at BIGINT NOT NULL,
                         PRIMARY KEY (session_id, vault_id, shared_with_email)
                     );
                     CREATE TABLE IF NOT EXISTS session_speaker_assignments (
                         session_id TEXT NOT NULL,
                         session_owner_email TEXT NOT NULL,
                         vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                         speaker_label TEXT NOT NULL,
                         user_email TEXT NOT NULL,
                         user_name TEXT NOT NULL,
                         person_id TEXT,
                         PRIMARY KEY (session_id, session_owner_email, vault_id, speaker_label),
                         FOREIGN KEY (session_id, session_owner_email)
                             REFERENCES vault_sessions(id, owner_email) ON DELETE CASCADE
                     );
                     ALTER TABLE session_speaker_assignments ADD COLUMN IF NOT EXISTS person_id TEXT;
                     CREATE TABLE IF NOT EXISTS talk_track_shares (
                         talk_track_id TEXT NOT NULL,
                         vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                         shared_with_email TEXT NOT NULL,
                         created_by TEXT NOT NULL,
                         created_at BIGINT NOT NULL,
                         PRIMARY KEY (talk_track_id, vault_id, shared_with_email)
                     );

                     CREATE INDEX IF NOT EXISTS idx_account_shares_record ON account_shares(vault_id, account_id);
                     CREATE INDEX IF NOT EXISTS idx_account_shares_email ON account_shares(LOWER(shared_with_email), vault_id);
                     CREATE INDEX IF NOT EXISTS idx_session_shares_record ON session_shares(vault_id, session_id);
                     CREATE INDEX IF NOT EXISTS idx_session_shares_email ON session_shares(LOWER(shared_with_email), vault_id);
                     CREATE INDEX IF NOT EXISTS idx_talk_track_shares_record ON talk_track_shares(vault_id, talk_track_id);
                     CREATE INDEX IF NOT EXISTS idx_talk_track_shares_email ON talk_track_shares(LOWER(shared_with_email), vault_id);
                 EXCEPTION WHEN OTHERS THEN
                     PERFORM pg_advisory_unlock(972316540551);
                     RAISE;
                 END;
                 PERFORM pg_advisory_unlock(972316540551);
             END $$",
        )
        .execute(&self.pool)
        .await?;

        // Organization vocabulary table - custom terms shared across the org
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS org_vocabulary (
                org_id TEXT NOT NULL REFERENCES organizations(id),
                term TEXT NOT NULL,
                created_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (org_id, term)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_org_vocabulary_org ON org_vocabulary(org_id)")
            .execute(&self.pool)
            .await?;

        // Organization acronyms table - acronym expansions shared across the org
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS org_acronyms (
                org_id TEXT NOT NULL REFERENCES organizations(id),
                acronym TEXT NOT NULL,
                expansion TEXT NOT NULL,
                created_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (org_id, acronym)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_org_acronyms_org ON org_acronyms(org_id)")
            .execute(&self.pool)
            .await?;

        // Vault-scoped vocabulary table - custom terms shared within a vault
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_vocabulary_terms (
                org_id TEXT REFERENCES organizations(id),
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                term TEXT NOT NULL,
                created_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (vault_id, term)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_vocabulary_terms_vault ON vault_vocabulary_terms(vault_id)")
            .execute(&self.pool)
            .await?;

        // Vault-scoped acronyms table - acronym expansions shared within a vault
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_acronyms_terms (
                org_id TEXT REFERENCES organizations(id),
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                acronym TEXT NOT NULL,
                expansion TEXT NOT NULL,
                created_by TEXT NOT NULL,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (vault_id, acronym)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_vault_acronyms_terms_vault ON vault_acronyms_terms(vault_id)")
            .execute(&self.pool)
            .await?;

        // Backfill legacy org-scoped terms into vault-scoped tables.
        // This keeps existing data available after moving terms to vault scope.
        sqlx::query(
            "INSERT INTO vault_vocabulary_terms (org_id, vault_id, term, created_by, created_at, updated_at)
             SELECT o.id, v.vault_id, ov.term, ov.created_by, ov.created_at, ov.updated_at
             FROM org_vocabulary ov
             JOIN organizations o ON o.id = ov.org_id
             JOIN vaults v ON v.org_id = o.id
             ON CONFLICT (vault_id, term) DO NOTHING",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "INSERT INTO vault_acronyms_terms (org_id, vault_id, acronym, expansion, created_by, created_at, updated_at)
             SELECT o.id, v.vault_id, oa.acronym, oa.expansion, oa.created_by, oa.created_at, oa.updated_at
             FROM org_acronyms oa
             JOIN organizations o ON o.id = oa.org_id
             JOIN vaults v ON v.org_id = o.id
             ON CONFLICT (vault_id, acronym) DO NOTHING",
        )
        .execute(&self.pool)
        .await?;

        // Web sessions table — browser-based cookie sessions for the webapp
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS web_sessions (
                token TEXT PRIMARY KEY,
                email TEXT NOT NULL,
                access_token TEXT,
                refresh_token TEXT,
                access_token_expires_at BIGINT,
                expires_at BIGINT NOT NULL,
                created_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        // Backward-compatible migration for existing deployments.
        sqlx::query("ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS access_token TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query("ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS refresh_token TEXT")
            .execute(&self.pool)
            .await?;
        sqlx::query(
            "ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS access_token_expires_at BIGINT",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_web_sessions_email ON web_sessions(email)")
            .execute(&self.pool)
            .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions(expires_at)",
        )
        .execute(&self.pool)
        .await?;

        // Provider-neutral calendar sync state. Push providers only signal that
        // "something changed"; this table is the server-owned source of truth
        // for channel lifecycle, lag diagnostics, and future incremental tokens.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS calendar_sync_state (
                owner_email TEXT NOT NULL,
                provider TEXT NOT NULL,
                calendar_id TEXT NOT NULL,
                selected_vault_id TEXT,
                sync_token TEXT,
                channel_id TEXT,
                resource_id TEXT,
                channel_token TEXT,
                channel_expires_at BIGINT,
                last_webhook_at BIGINT,
                last_enqueued_at BIGINT,
                last_success_at BIGINT,
                last_failure_at BIGINT,
                last_error TEXT,
                status TEXT NOT NULL DEFAULT 'idle',
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (owner_email, provider, calendar_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_sync_state_status
             ON calendar_sync_state(status, updated_at)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_sync_state_channel
             ON calendar_sync_state(provider, channel_id)",
        )
        .execute(&self.pool)
        .await?;

        // Immutable-ish webhook receipt log for provider push diagnostics.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS calendar_webhook_receipts (
                id UUID PRIMARY KEY,
                provider TEXT NOT NULL,
                owner_email TEXT,
                calendar_id TEXT,
                channel_id TEXT,
                resource_id TEXT,
                resource_state TEXT,
                message_number TEXT,
                raw_headers TEXT NOT NULL,
                received_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_webhook_receipts_owner_received
             ON calendar_webhook_receipts(owner_email, received_at DESC)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_webhook_receipts_channel
             ON calendar_webhook_receipts(provider, channel_id, received_at DESC)",
        )
        .execute(&self.pool)
        .await?;

        // Durable provider-neutral sync queue. One active row per dedupe key
        // keeps webhook storms cheap while still preserving each receipt above.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS calendar_sync_jobs (
                id UUID PRIMARY KEY,
                owner_email TEXT NOT NULL,
                provider TEXT NOT NULL,
                calendar_id TEXT NOT NULL,
                vault_id TEXT,
                reason TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'queued',
                dedupe_key TEXT NOT NULL UNIQUE,
                receipt_id UUID,
                not_before BIGINT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                max_attempts INTEGER NOT NULL DEFAULT 5,
                rerun_requested BOOLEAN NOT NULL DEFAULT false,
                locked_at BIGINT,
                finished_at BIGINT,
                last_error TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "ALTER TABLE calendar_sync_jobs
             ADD COLUMN IF NOT EXISTS rerun_requested BOOLEAN NOT NULL DEFAULT false",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_sync_jobs_state_due
             ON calendar_sync_jobs(state, not_before, updated_at)",
        )
        .execute(&self.pool)
        .await?;

        // Calendar event mirror for the incremental-token provider design. The
        // current Google worker still reconciles directly into Ida sessions; this
        // table is the canonical landing zone for the next provider or token pass.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS calendar_events (
                owner_email TEXT NOT NULL,
                provider TEXT NOT NULL,
                calendar_id TEXT NOT NULL,
                provider_event_id TEXT NOT NULL,
                status TEXT,
                summary TEXT,
                start_at TEXT,
                end_at TEXT,
                provider_updated_at TEXT,
                etag TEXT,
                recurring_event_id TEXT,
                html_link TEXT,
                raw_event TEXT,
                deleted BOOLEAN NOT NULL DEFAULT false,
                mirrored_at BIGINT NOT NULL,
                PRIMARY KEY (owner_email, provider, calendar_id, provider_event_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_calendar_events_owner_start
             ON calendar_events(owner_email, provider, calendar_id, start_at)",
        )
        .execute(&self.pool)
        .await?;

        // Backfill slugs for existing vaults
        let vaults_without_slugs: Vec<(String, String)> = sqlx::query_as(
            "SELECT vault_id, name FROM vaults WHERE slug IS NULL AND deleted_at IS NULL",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        for (vid, vname) in vaults_without_slugs {
            if let Ok(slug) = self.generate_unique_slug(&vname, Some(&vid)).await {
                sqlx::query("UPDATE vaults SET slug = $1 WHERE vault_id = $2")
                    .bind(&slug)
                    .bind(&vid)
                    .execute(&self.pool)
                    .await
                    .ok();
            }
        }

        // ── People tables ────────────────────────────────────────────────────
        // vault_people: first-class person identity, vault-scoped
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_people (
                id TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                canonical_email TEXT NOT NULL,
                name TEXT,
                title TEXT,
                is_internal BOOLEAN NOT NULL DEFAULT false,
                internal_user_email TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, vault_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_people_vault_email \
             ON vault_people(vault_id, lower(canonical_email)) WHERE deleted = false",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_people_vault \
             ON vault_people(vault_id)",
        )
        .execute(&self.pool)
        .await?;

        // vault_account_people: links a Person to an Account with optional overrides
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_account_people (
                id TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                account_id TEXT NOT NULL,
                person_id TEXT NOT NULL,
                override_role TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, vault_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_account_people_link \
             ON vault_account_people(vault_id, account_id, person_id) WHERE deleted = false",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_account_people_account \
             ON vault_account_people(vault_id, account_id)",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query("ALTER TABLE vault_account_people DROP COLUMN IF EXISTS override_name")
            .execute(&self.pool)
            .await
            .ok();

        // vault_session_people: links a Person to a Session (meeting participant snapshot)
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS vault_session_people (
                id TEXT NOT NULL,
                vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE,
                session_id TEXT NOT NULL,
                person_id TEXT NOT NULL,
                response_status TEXT,
                is_self BOOLEAN NOT NULL DEFAULT false,
                attendees_omitted BOOLEAN NOT NULL DEFAULT false,
                source_event_id TEXT,
                created_at BIGINT NOT NULL,
                updated_at BIGINT NOT NULL,
                deleted BOOLEAN NOT NULL DEFAULT false,
                PRIMARY KEY (id, vault_id)
            )",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_vault_session_people_link \
             ON vault_session_people(vault_id, session_id, person_id) WHERE deleted = false",
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_vault_session_people_session \
             ON vault_session_people(vault_id, session_id)",
        )
        .execute(&self.pool)
        .await?;

        gmail_sync::initialize(&self.pool).await?;
        crate::account_research::initialize(&self.pool).await?;

        // Run data migrations
        self.run_migrations().await?;

        sqlx::query("ALTER TABLE vault_people ADD COLUMN IF NOT EXISTS person_identity JSONB")
            .execute(&self.pool)
            .await?;
        sqlx::query("CREATE TABLE IF NOT EXISTS vault_person_merge_audit (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(vault_id) ON DELETE CASCADE, target_id TEXT NOT NULL, source_id TEXT NOT NULL, actor_email TEXT NOT NULL, snapshot JSONB NOT NULL, created_at BIGINT NOT NULL)")
            .execute(&self.pool).await?;

        debug!("Cloud database schema initialized");
        Ok(())
    }

    /// Run data migrations
    async fn run_migrations(&self) -> Result<()> {
        migrations::run_migrations(self).await
    }

    // ========================================================================
    // Vault Methods
    // ========================================================================

    async fn generate_unique_slug(
        &self,
        name: &str,
        exclude_vault_id: Option<&str>,
    ) -> Result<String> {
        let base = slugify(name);
        let base_is_reserved = matches!(base.as_str(), "setup");

        // Check if base slug is available
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vaults WHERE slug = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR vault_id != $2)",
        )
        .bind(&base)
        .bind(exclude_vault_id)
        .fetch_optional(&self.pool)
        .await?;

        if existing.is_none() && !base_is_reserved {
            return Ok(base);
        }

        // Append short random suffix
        for _ in 0..10 {
            let suffix: String = (0..4)
                .map(|_| {
                    let idx = rand::random::<u8>() % 36;
                    if idx < 10 {
                        (b'0' + idx) as char
                    } else {
                        (b'a' + idx - 10) as char
                    }
                })
                .collect();
            let candidate = format!("{}-{}", &base[..base.len().min(43)], suffix);
            if matches!(candidate.as_str(), "setup") {
                continue;
            }
            let exists: Option<String> = sqlx::query_scalar(
                "SELECT vault_id FROM vaults WHERE slug = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR vault_id != $2)",
            )
            .bind(&candidate)
            .bind(exclude_vault_id)
            .fetch_optional(&self.pool)
            .await?;
            if exists.is_none() {
                return Ok(candidate);
            }
        }

        // Fallback: use uuid prefix
        Ok(format!(
            "{}-{}",
            &base[..base.len().min(40)],
            &Uuid::new_v4().to_string()[..7]
        ))
    }

    /// Register or update a vault in the cloud
    pub async fn register_vault(
        &self,
        vault_id: &str,
        name: &str,
        slug: Option<&str>,
        logo_url: Option<&str>,
        owner_email: &str,
        org_id: Option<&str>,
        fiscal_year_config: Option<&FiscalYearConfig>,
        account_stages: Option<&serde_json::Value>,
        calendar_domain_rules: Option<&serde_json::Value>,
    ) -> Result<CloudVaultInfo> {
        let now = Utc::now().timestamp();

        let normalized_logo_url: Option<String> = logo_url
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);

        let normalized_org_id = match org_id.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) if value.eq_ignore_ascii_case("personal") => None,
            Some(value) => {
                let canonical_org_id: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM organizations WHERE LOWER(id) = LOWER($1) LIMIT 1",
                )
                .bind(value)
                .fetch_optional(&self.pool)
                .await?;

                match canonical_org_id {
                    Some(existing) => Some(existing),
                    None => {
                        warn!(
                            vault_id = %vault_id,
                            owner_email = %owner_email,
                            requested_org_id = %value,
                            "Auto-creating organization record for vault metadata"
                        );

                        self.create_organization(value, value).await?;
                        Some(value.to_string())
                    }
                }
            }
            None => None,
        };

        let normalized_fiscal_year_config =
            fiscal_year_config.and_then(|config| serde_json::to_string(config).ok());
        let normalized_account_stages = account_stages
            .and_then(|stages| serde_json::to_string(stages).ok())
            .filter(|s| s != "null");
        let normalized_calendar_domain_rules = calendar_domain_rules
            .and_then(|config| serde_json::to_string(config).ok())
            .filter(|s| s != "null");

        let requested_slug = slug.map(str::trim).filter(|value| !value.is_empty());
        if let Some(requested_slug) = requested_slug {
            if requested_slug.eq_ignore_ascii_case("setup") {
                anyhow::bail!("That workspace URL is reserved");
            }
        }
        let existing_slug: Option<String> =
            sqlx::query_scalar("SELECT slug FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?
                .flatten();

        let slug = if let Some(requested) = requested_slug {
            self.generate_unique_slug(requested, Some(vault_id)).await?
        } else if let Some(current_slug) = existing_slug.filter(|value| !value.trim().is_empty()) {
            current_slug
        } else {
            self.generate_unique_slug(name, Some(vault_id)).await?
        };

        // Upsert vault
        let saved_logo_url: Option<String> = sqlx::query_scalar(
            "INSERT INTO vaults (vault_id, name, logo_url, fiscal_year_config, account_stages, calendar_domain_rules, slug, owner_email, org_id, created_at, updated_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
             ON CONFLICT (vault_id) DO UPDATE SET
                name = EXCLUDED.name,
                logo_url = CASE WHEN $11 THEN EXCLUDED.logo_url ELSE vaults.logo_url END,
                fiscal_year_config = COALESCE(EXCLUDED.fiscal_year_config, vaults.fiscal_year_config),
                account_stages = COALESCE(EXCLUDED.account_stages, vaults.account_stages),
                calendar_domain_rules = COALESCE(EXCLUDED.calendar_domain_rules, vaults.calendar_domain_rules),
                slug = EXCLUDED.slug,
                org_id = EXCLUDED.org_id,
                updated_at = EXCLUDED.updated_at
             RETURNING logo_url",
        )
        .bind(vault_id)
        .bind(name)
        .bind(normalized_logo_url.as_deref())
        .bind(normalized_fiscal_year_config.as_deref())
        .bind(normalized_account_stages.as_deref())
        .bind(normalized_calendar_domain_rules.as_deref())
        .bind(&slug)
        .bind(owner_email)
        .bind(normalized_org_id.as_deref())
        .bind(now)
        .bind(logo_url.is_some())
        .fetch_one(&self.pool)
        .await?;

        let effective_owner: Option<String> =
            sqlx::query_scalar("SELECT owner_email FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?;

        if let Some(effective_owner_email) = effective_owner {
            sqlx::query(
                "INSERT INTO vault_members (vault_id, email, can_read, can_write, can_admin, created_at)
                 VALUES ($1, $2, true, true, true, $3)
                 ON CONFLICT (vault_id, email) DO UPDATE SET
                    can_read = true,
                    can_write = true,
                    can_admin = true",
            )
            .bind(vault_id)
            .bind(effective_owner_email)
            .bind(now)
            .execute(&self.pool)
            .await?;
        }

        // Get chunk count
        let chunk_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_chunks dc
             JOIN sync_metadata sm ON dc.id = sm.chunk_id
             WHERE dc.vault_id = $1 AND sm.deleted = false",
        )
        .bind(vault_id)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(0);

        Ok(CloudVaultInfo {
            vault_id: vault_id.to_string(),
            name: name.to_string(),
            logo_url: saved_logo_url,
            fiscal_year_config: fiscal_year_config.cloned(),
            account_stages: account_stages.cloned(),
            calendar_domain_rules: calendar_domain_rules
                .cloned()
                .and_then(|raw| serde_json::from_value::<CalendarDomainRules>(raw).ok()),
            slug: Some(slug),
            owner_email: owner_email.to_string(),
            org_id: normalized_org_id,
            can_join_by_domain: false,
            permission: "owner".to_string(),
            chunk_count,
            last_modified: now,
        })
    }

    /// List all vaults a user has access to
    pub async fn list_user_vaults(
        &self,
        email: &str,
        org_ids: &[String],
        writable_orgs: &[String],
    ) -> Result<Vec<CloudVaultInfo>> {
        let mut vaults: Vec<CloudVaultInfo> = Vec::new();

        // 1. Vaults owned by the user
        let owned: Vec<CloudVaultInfo> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                String,
                Option<String>,
                i64,
                i64,
            ),
        >(
            "SELECT v.vault_id, v.name, v.logo_url, v.fiscal_year_config, v.account_stages, v.calendar_domain_rules, v.slug, v.owner_email, v.org_id, v.updated_at,
                    (SELECT COUNT(*) FROM document_chunks dc
                     JOIN sync_metadata sm ON dc.id = sm.chunk_id
                     WHERE dc.vault_id = v.vault_id AND sm.deleted = false) as chunk_count
             FROM vaults v WHERE v.owner_email = $1 AND v.deleted_at IS NULL",
        )
        .bind(email)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(vault_id, name, logo_url, fiscal_year_config, account_stages, calendar_domain_rules, slug, owner_email, org_id, updated_at, chunk_count)| {
                CloudVaultInfo {
                    vault_id,
                    name,
                    logo_url,
                    fiscal_year_config: fiscal_year_config
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<FiscalYearConfig>(raw).ok()),
                    account_stages: account_stages
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
                    calendar_domain_rules: calendar_domain_rules
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<CalendarDomainRules>(raw).ok()),
                    slug,
                    owner_email,
                    org_id,
                    can_join_by_domain: false,
                    permission: "owner".to_string(),
                    chunk_count,
                    last_modified: updated_at,
                }
            },
        )
        .collect();

        vaults.extend(owned);

        // 2. Vaults shared via explicit vault memberships
        let shared: Vec<CloudVaultInfo> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                String,
                Option<String>,
                i64,
                i64,
                bool,
                bool,
                bool,
            ),
        >(
            "SELECT v.vault_id, v.name, v.logo_url, v.fiscal_year_config, v.account_stages, v.calendar_domain_rules, v.slug, v.owner_email, v.org_id, v.updated_at,
                        (SELECT COUNT(*) FROM document_chunks dc
                         JOIN sync_metadata sm ON dc.id = sm.chunk_id
                         WHERE dc.vault_id = v.vault_id AND sm.deleted = false) as chunk_count,
                        vm.can_read,
                        vm.can_write,
                        vm.can_admin
                 FROM vaults v
                 JOIN vault_members vm ON vm.vault_id = v.vault_id
                 WHERE LOWER(vm.email) = LOWER($1)
                   AND v.owner_email != $2
                                     AND v.deleted_at IS NULL
                   AND (vm.can_read = true OR vm.can_write = true OR vm.can_admin = true)",
        )
        .bind(email)
        .bind(email)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(
                vault_id,
                name,
                logo_url,
                fiscal_year_config,
                account_stages,
                calendar_domain_rules,
                slug,
                owner_email,
                org_id,
                updated_at,
                chunk_count,
                can_read,
                can_write,
                can_admin,
            )| {
                let permission = if can_admin {
                    "admin"
                } else if can_write {
                    "write"
                } else if can_read {
                    "read"
                } else {
                    "read"
                };
                CloudVaultInfo {
                    vault_id,
                    name,
                    logo_url,
                    fiscal_year_config: fiscal_year_config
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<FiscalYearConfig>(raw).ok()),
                    account_stages: account_stages
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
                    calendar_domain_rules: calendar_domain_rules
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<CalendarDomainRules>(raw).ok()),
                    slug,
                    owner_email,
                    org_id,
                    can_join_by_domain: false,
                    permission: permission.to_string(),
                    chunk_count,
                    last_modified: updated_at,
                }
            },
        )
        .collect();

        vaults.extend(shared);

        // 3. Optional domain-based discovery for org vaults.
        // This does NOT create explicit vault_members rows.
        if !org_ids.is_empty() {
            let email_domain = email.split('@').nth(1).unwrap_or_default().trim();

            if !email_domain.is_empty() {
                let org_shared: Vec<(
                    String,
                    String,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    String,
                    Option<String>,
                    i64,
                    i64,
                    bool,
                )> = sqlx::query_as(
                    "SELECT v.vault_id, v.name, v.logo_url, v.fiscal_year_config, v.account_stages, v.calendar_domain_rules, v.slug, v.owner_email, v.org_id, v.updated_at,
                                (SELECT COUNT(*) FROM document_chunks dc
                                 JOIN sync_metadata sm ON dc.id = sm.chunk_id
                                 WHERE dc.vault_id = v.vault_id AND sm.deleted = false) as chunk_count,
                                (v.domain_join_access <> 'off' AND LOWER(SPLIT_PART(v.owner_email, '@', 2)) = LOWER($2)
                                 AND NOT EXISTS (SELECT 1 FROM vault_members vm
                                                 WHERE vm.vault_id = v.vault_id AND LOWER(vm.email) = LOWER($3)))
                         FROM vaults v
                         JOIN organization_domains od
                           ON od.org_id = v.org_id
                        WHERE v.org_id = ANY($1)
                          AND LOWER(od.domain) = LOWER($2)
                          AND od.auto_discover_vaults = true
                          AND v.owner_email != $3
                          AND v.deleted_at IS NULL",
                )
                .bind(org_ids)
                .bind(email_domain)
                .bind(email)
                .fetch_all(&self.pool)
                .await?
                .into_iter()
                .collect();

                for (
                    vault_id,
                    name,
                    logo_url,
                    fiscal_year_config,
                    account_stages,
                    calendar_domain_rules,
                    slug,
                    owner_email,
                    org_id,
                    updated_at,
                    chunk_count,
                    can_join_by_domain,
                ) in org_shared
                {
                    let can_write = org_id
                        .as_deref()
                        .map(|id| writable_orgs.iter().any(|org| org.eq_ignore_ascii_case(id)))
                        .unwrap_or(false);

                    vaults.push(CloudVaultInfo {
                        vault_id,
                        name,
                        logo_url,
                        fiscal_year_config: fiscal_year_config
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<FiscalYearConfig>(raw).ok()),
                        account_stages: account_stages
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
                        calendar_domain_rules: calendar_domain_rules
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<CalendarDomainRules>(raw).ok()),
                        slug,
                        owner_email,
                        org_id,
                        can_join_by_domain,
                        permission: if can_write { "write" } else { "read" }.to_string(),
                        chunk_count,
                        last_modified: updated_at,
                    });
                }
            }
        }

        // Deduplicate by vault_id, keeping the highest permission.
        // Order: owner > admin > write > read.
        fn permission_rank(permission: &str) -> u8 {
            match permission.trim().to_ascii_lowercase().as_str() {
                "owner" => 4,
                "admin" => 3,
                "write" => 2,
                "read" => 1,
                _ => 0,
            }
        }

        let mut unique: std::collections::HashMap<String, CloudVaultInfo> =
            std::collections::HashMap::new();
        for vault in vaults {
            match unique.get(&vault.vault_id) {
                Some(existing) => {
                    if permission_rank(&vault.permission) > permission_rank(&existing.permission) {
                        unique.insert(vault.vault_id.clone(), vault);
                    }
                }
                None => {
                    unique.insert(vault.vault_id.clone(), vault);
                }
            }
        }

        Ok(unique.into_values().collect())
    }

    /// Resolve one active vault for the explicit super-admin workspace access flow.
    /// Authorization is enforced by the admin route before this method is called.
    pub async fn get_vault_for_super_admin(
        &self,
        vault_id: &str,
    ) -> Result<Option<CloudVaultInfo>> {
        type AdminVaultRow = (
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            Option<String>,
            i64,
            i64,
        );

        let row = sqlx::query_as::<_, AdminVaultRow>(
            r#"
            SELECT
                v.vault_id,
                v.name,
                v.logo_url,
                v.fiscal_year_config,
                v.account_stages,
                v.calendar_domain_rules,
                v.slug,
                v.owner_email,
                v.org_id,
                v.updated_at,
                (
                    SELECT COUNT(*)
                    FROM document_chunks dc
                    JOIN sync_metadata sm ON sm.chunk_id = dc.id
                    WHERE dc.vault_id = v.vault_id
                      AND sm.deleted = false
                ) AS chunk_count
            FROM vaults v
            WHERE v.vault_id = $1
              AND v.deleted_at IS NULL
            "#,
        )
        .bind(vault_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(
            |(
                vault_id,
                name,
                logo_url,
                fiscal_year_config,
                account_stages,
                calendar_domain_rules,
                slug,
                owner_email,
                org_id,
                updated_at,
                chunk_count,
            )| CloudVaultInfo {
                vault_id,
                name,
                logo_url,
                fiscal_year_config: fiscal_year_config
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<FiscalYearConfig>(raw).ok()),
                account_stages: account_stages
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
                calendar_domain_rules: calendar_domain_rules
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<CalendarDomainRules>(raw).ok()),
                slug,
                owner_email,
                org_id,
                // Super-admin workspace access is deliberately read-only. Administrative
                // membership/settings operations have their own authorization path, but
                // normal workspace data must never inherit the global super-admin role.
                can_join_by_domain: false,
                permission: "read".to_string(),
                chunk_count,
                last_modified: updated_at,
            },
        ))
    }

    /// Check if user can read from a vault
    pub async fn can_read_vault(
        &self,
        vault_id: &str,
        email: &str,
        org_ids: &[String],
    ) -> Result<bool> {
        if self.is_vault_soft_deleted(vault_id).await.unwrap_or(false) {
            return Ok(false);
        }

        let has_membership_read: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_members
                WHERE vault_id = $1
                  AND LOWER(email) = LOWER($2)
                  AND (can_read = true OR can_write = true OR can_admin = true)
            )",
        )
        .bind(vault_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        if has_membership_read {
            return Ok(true);
        }

        // Optional fallback: domain-based org vault discovery, controlled per org domain.
        let has_domain_discovery_read: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vaults v
                JOIN organization_domains od ON od.org_id = v.org_id
                WHERE v.vault_id = $1
                  AND v.deleted_at IS NULL
                  AND v.org_id = ANY($3)
                  AND od.auto_discover_vaults = true
                  AND LOWER(od.domain) = LOWER(SPLIT_PART($2, '@', 2))
            )",
        )
        .bind(vault_id)
        .bind(email)
        .bind(org_ids)
        .fetch_one(&self.pool)
        .await?;

        if has_domain_discovery_read {
            return Ok(true);
        }

        Ok(false)
    }

    /// Check if user can write to a vault
    pub async fn can_write_vault(
        &self,
        vault_id: &str,
        email: &str,
        writable_orgs: &[String],
    ) -> Result<bool> {
        if self.is_vault_soft_deleted(vault_id).await.unwrap_or(false) {
            return Ok(false);
        }

        let has_membership_write: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_members
                WHERE vault_id = $1
                  AND LOWER(email) = LOWER($2)
                  AND (can_write = true OR can_admin = true)
            )",
        )
        .bind(vault_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        if has_membership_write {
            return Ok(true);
        }

        // Optional fallback: domain-based org vault discovery with org-level write permission.
        let has_domain_discovery_write: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vaults v
                JOIN organization_domains od ON od.org_id = v.org_id
                WHERE v.vault_id = $1
                  AND v.deleted_at IS NULL
                  AND v.org_id = ANY($3)
                  AND od.auto_discover_vaults = true
                  AND LOWER(od.domain) = LOWER(SPLIT_PART($2, '@', 2))
            )",
        )
        .bind(vault_id)
        .bind(email)
        .bind(writable_orgs)
        .fetch_one(&self.pool)
        .await?;

        if has_domain_discovery_write {
            return Ok(true);
        }

        Ok(false)
    }

    /// High-risk integrations such as calendar ingestion require an explicit
    /// relationship to the workspace. Organization/domain discovery is useful
    /// for ordinary collaboration, but must never let an admin's personal
    /// external data materialize inside a workspace they are merely viewing.
    pub async fn can_write_vault_direct(&self, vault_id: &str, email: &str) -> Result<bool> {
        if self.is_vault_soft_deleted(vault_id).await.unwrap_or(false) {
            return Ok(false);
        }

        let can_write: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vaults v
                WHERE v.vault_id = $1
                  AND v.deleted_at IS NULL
                  AND (
                    LOWER(v.owner_email) = LOWER($2)
                    OR EXISTS (
                        SELECT 1
                        FROM vault_members vm
                        WHERE vm.vault_id = v.vault_id
                          AND LOWER(vm.email) = LOWER($2)
                          AND (vm.can_write = true OR vm.can_admin = true)
                    )
                  )
            )",
        )
        .bind(vault_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(can_write)
    }

    pub async fn vault_exists(&self, vault_id: &str) -> Result<bool> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM vaults WHERE vault_id = $1)")
                .bind(vault_id)
                .fetch_one(&self.pool)
                .await?;

        Ok(exists)
    }

    /// Check if user can administer members/settings for a vault
    pub async fn can_admin_vault(&self, vault_id: &str, email: &str) -> Result<bool> {
        if self.is_super_admin(email).await.unwrap_or(false) {
            return Ok(true);
        }

        let is_admin_member: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_members
                WHERE vault_id = $1
                  AND LOWER(email) = LOWER($2)
                  AND can_admin = true
            )",
        )
        .bind(vault_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(is_admin_member)
    }

    pub async fn can_access_account_for_user(
        &self,
        vault_id: &str,
        account_id: &str,
        email: &str,
    ) -> Result<bool> {
        Self::can_access_account_on(
            &mut *self.pool.acquire().await?,
            vault_id,
            account_id,
            email,
        )
        .await
    }

    pub(crate) async fn can_access_account_on(
        conn: &mut PgConnection,
        vault_id: &str,
        account_id: &str,
        email: &str,
    ) -> Result<bool> {
        let can_access: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_accounts a
                JOIN vaults v
                  ON v.vault_id = a.vault_id
                 AND v.deleted_at IS NULL
                WHERE a.vault_id = $1
                  AND a.id = $2
                  AND a.deleted = false
                  AND (
                        LOWER(v.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM vault_members vm
                            WHERE vm.vault_id = a.vault_id
                              AND LOWER(vm.email) = LOWER($3)
                              AND (vm.can_read = true OR vm.can_write = true OR vm.can_admin = true)
                        )
                        OR LOWER(a.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM jsonb_array_elements_text(COALESCE(NULLIF(a.assignees, ''), '[]')::jsonb) AS assignee(email)
                            WHERE LOWER(assignee.email) = LOWER($3)
                        )
                        OR EXISTS (
                            SELECT 1
                            FROM account_shares s
                            WHERE s.vault_id = a.vault_id
                              AND s.account_id = a.id
                              AND LOWER(s.shared_with_email) = LOWER($3)
                        )
                  )
            )",
        )
        .bind(vault_id)
        .bind(account_id)
        .bind(email)
        .fetch_one(conn)
        .await?;

        Ok(can_access)
    }

    pub async fn can_access_session_for_user(
        &self,
        vault_id: &str,
        session_id: &str,
        email: &str,
    ) -> Result<bool> {
        let can_access: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_sessions s
                WHERE s.vault_id = $1
                  AND s.id = $2
                  AND s.deleted = false
                  AND (
                        LOWER(s.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM session_shares ss
                            WHERE ss.vault_id = s.vault_id
                              AND ss.session_id = s.id
                              AND LOWER(ss.shared_with_email) = LOWER($3)
                        )
                  )
            )",
        )
        .bind(vault_id)
        .bind(session_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(can_access)
    }

    pub async fn can_access_session_event_for_user(
        &self,
        vault_id: &str,
        session_id: &str,
        email: &str,
    ) -> Result<bool> {
        let can_access: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_sessions s
                WHERE s.vault_id = $1
                  AND s.id = $2
                  AND (
                        LOWER(s.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM session_shares ss
                            WHERE ss.vault_id = s.vault_id
                              AND ss.session_id = s.id
                              AND LOWER(ss.shared_with_email) = LOWER($3)
                        )
                  )
            )",
        )
        .bind(vault_id)
        .bind(session_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(can_access)
    }

    pub async fn can_access_talk_track_for_user(
        &self,
        vault_id: &str,
        talk_track_id: &str,
        email: &str,
    ) -> Result<bool> {
        let can_access: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM vault_talk_tracks t
                WHERE t.vault_id = $1
                  AND t.id = $2
                  AND t.deleted = false
                  AND (
                        LOWER(t.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM talk_track_shares ts
                            WHERE ts.vault_id = t.vault_id
                              AND ts.talk_track_id = t.id
                              AND LOWER(ts.shared_with_email) = LOWER($3)
                        )
                  )
            )",
        )
        .bind(vault_id)
        .bind(talk_track_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(can_access)
    }

    pub async fn can_access_talk_track_event_for_user(
        &self,
        vault_id: &str,
        talk_track_id: &str,
        email: &str,
    ) -> Result<bool> {
        let can_access: bool = sqlx::query_scalar(
            "SELECT (
                EXISTS(
                    SELECT 1
                    FROM vault_talk_tracks t
                    WHERE t.vault_id = $1
                      AND t.id = $2
                      AND (
                            LOWER(t.owner_email) = LOWER($3)
                            OR EXISTS (
                                SELECT 1
                                FROM talk_track_shares ts
                                WHERE ts.vault_id = t.vault_id
                                  AND ts.talk_track_id = t.id
                                  AND LOWER(ts.shared_with_email) = LOWER($3)
                            )
                      )
                )
                OR EXISTS(
                    SELECT 1
                    FROM vaults v
                    WHERE v.vault_id = $1
                      AND v.deleted_at IS NULL
                      AND (
                            LOWER(v.owner_email) = LOWER($3)
                            OR EXISTS (
                                SELECT 1
                                FROM vault_members vm
                                WHERE vm.vault_id = v.vault_id
                                  AND LOWER(vm.email) = LOWER($3)
                                  AND vm.can_read = true
                            )
                            OR EXISTS (
                                SELECT 1
                                FROM user_permissions up
                                WHERE up.org_id = v.org_id
                                  AND LOWER(up.email) = LOWER($3)
                                  AND up.can_read = true
                            )
                      )
                )
            )",
        )
        .bind(vault_id)
        .bind(talk_track_id)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(can_access)
    }

    pub async fn get_talk_track_vault_and_owner(
        &self,
        talk_track_id: &str,
    ) -> Result<Option<(String, String)>> {
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT vault_id, owner_email
             FROM vault_talk_tracks
             WHERE id = $1
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(talk_track_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row)
    }

    pub async fn grant_account_share(
        &self,
        account_id: &str,
        vault_id: &str,
        shared_with_email: &str,
        created_by: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let target_email = shared_with_email.trim().to_ascii_lowercase();

        sqlx::query(
            "INSERT INTO account_shares (account_id, vault_id, shared_with_email, created_by, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (account_id, vault_id, shared_with_email) DO NOTHING",
        )
        .bind(account_id)
        .bind(vault_id)
        .bind(&target_email)
        .bind(created_by)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn revoke_account_share(
        &self,
        account_id: &str,
        vault_id: &str,
        shared_with_email: &str,
    ) -> Result<()> {
        sqlx::query(
            "DELETE FROM account_shares
             WHERE account_id = $1
               AND vault_id = $2
               AND LOWER(shared_with_email) = LOWER($3)",
        )
        .bind(account_id)
        .bind(vault_id)
        .bind(shared_with_email)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_account_shares(
        &self,
        account_id: &str,
        vault_id: &str,
    ) -> Result<Vec<RecordShareEntry>> {
        let rows: Vec<RecordShareEntry> = sqlx::query_as(
            "SELECT shared_with_email, created_by, created_at
             FROM account_shares
             WHERE account_id = $1
               AND vault_id = $2
             ORDER BY LOWER(shared_with_email) ASC",
        )
        .bind(account_id)
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows)
    }

    pub async fn grant_session_share(
        &self,
        session_id: &str,
        vault_id: &str,
        shared_with_email: &str,
        created_by: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let target_email = shared_with_email.trim().to_ascii_lowercase();

        sqlx::query(
            "INSERT INTO session_shares (session_id, vault_id, shared_with_email, created_by, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (session_id, vault_id, shared_with_email) DO NOTHING",
        )
        .bind(session_id)
        .bind(vault_id)
        .bind(&target_email)
        .bind(created_by)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn revoke_session_share(
        &self,
        session_id: &str,
        vault_id: &str,
        shared_with_email: &str,
    ) -> Result<()> {
        sqlx::query(
            "DELETE FROM session_shares
             WHERE session_id = $1
               AND vault_id = $2
               AND LOWER(shared_with_email) = LOWER($3)",
        )
        .bind(session_id)
        .bind(vault_id)
        .bind(shared_with_email)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_session_shares(
        &self,
        session_id: &str,
        vault_id: &str,
    ) -> Result<Vec<RecordShareEntry>> {
        let rows: Vec<RecordShareEntry> = sqlx::query_as(
            "SELECT shared_with_email, created_by, created_at
             FROM session_shares
             WHERE session_id = $1
               AND vault_id = $2
             ORDER BY LOWER(shared_with_email) ASC",
        )
        .bind(session_id)
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows)
    }

    pub async fn grant_talk_track_share(
        &self,
        talk_track_id: &str,
        vault_id: &str,
        shared_with_email: &str,
        created_by: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let target_email = shared_with_email.trim().to_ascii_lowercase();

        sqlx::query(
            "INSERT INTO talk_track_shares (talk_track_id, vault_id, shared_with_email, created_by, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (talk_track_id, vault_id, shared_with_email) DO NOTHING",
        )
        .bind(talk_track_id)
        .bind(vault_id)
        .bind(&target_email)
        .bind(created_by)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn revoke_talk_track_share(
        &self,
        talk_track_id: &str,
        vault_id: &str,
        shared_with_email: &str,
    ) -> Result<()> {
        sqlx::query(
            "DELETE FROM talk_track_shares
             WHERE talk_track_id = $1
               AND vault_id = $2
               AND LOWER(shared_with_email) = LOWER($3)",
        )
        .bind(talk_track_id)
        .bind(vault_id)
        .bind(shared_with_email)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_talk_track_shares(
        &self,
        talk_track_id: &str,
        vault_id: &str,
    ) -> Result<Vec<RecordShareEntry>> {
        let rows: Vec<RecordShareEntry> = sqlx::query_as(
            "SELECT shared_with_email, created_by, created_at
             FROM talk_track_shares
             WHERE talk_track_id = $1
               AND vault_id = $2
             ORDER BY LOWER(shared_with_email) ASC",
        )
        .bind(talk_track_id)
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows)
    }

    pub async fn is_vault_soft_deleted(&self, vault_id: &str) -> Result<bool> {
        let deleted: Option<i64> =
            sqlx::query_scalar("SELECT deleted_at FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(deleted.is_some())
    }

    /// Permission check for destructive vault operations (soft-delete/restore/purge).
    ///
    /// Rules:
    /// - super admin can always delete
    /// - vault owner can delete
    /// - explicit vault admins can delete
    /// - org admins (user_permissions.can_admin) can delete org-scoped vaults
    pub async fn can_delete_vault(&self, vault_id: &str, email: &str) -> Result<bool> {
        if self.is_super_admin(email).await.unwrap_or(false) {
            return Ok(true);
        }

        let owner_email: Option<String> =
            sqlx::query_scalar("SELECT owner_email FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?;

        if owner_email
            .as_ref()
            .map(|owner| owner.eq_ignore_ascii_case(email))
            .unwrap_or(false)
        {
            return Ok(true);
        }

        if self.can_admin_vault(vault_id, email).await.unwrap_or(false) {
            return Ok(true);
        }

        // Org-scoped admin permission
        let org_id: Option<String> =
            sqlx::query_scalar("SELECT org_id FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?
                .flatten();

        if let Some(org_id) = org_id {
            if self
                .has_admin_permission(email, &org_id)
                .await
                .unwrap_or(false)
            {
                return Ok(true);
            }
        }

        Ok(false)
    }

    pub async fn soft_delete_vault(
        &self,
        vault_id: &str,
        deleted_by: &str,
        retention_days: i64,
        delete_reason: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let purge_after = now + (retention_days * 24 * 60 * 60);

        sqlx::query(
            "UPDATE vaults
             SET deleted_at = $2,
                 purge_after = $3,
                 deleted_by = $4,
                 delete_reason = $5,
                 updated_at = $2
             WHERE vault_id = $1",
        )
        .bind(vault_id)
        .bind(now)
        .bind(purge_after)
        .bind(deleted_by)
        .bind(delete_reason)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn restore_vault(&self, vault_id: &str, restored_by: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "UPDATE vaults
             SET deleted_at = NULL,
                 purge_after = NULL,
                 deleted_by = NULL,
                 delete_reason = NULL,
                 updated_at = $2
             WHERE vault_id = $1",
        )
        .bind(vault_id)
        .bind(now)
        .execute(&self.pool)
        .await?;

        info!(vault_id = %vault_id, restored_by = %restored_by, "Restored soft-deleted vault");
        Ok(())
    }

    pub async fn get_vault_basic_info(
        &self,
        vault_id: &str,
    ) -> Result<Option<(String, Option<String>, Option<String>, i64)>> {
        // name, org_id, logo_url, updated_at
        let row: Option<(String, Option<String>, Option<String>, i64)> = sqlx::query_as(
            "SELECT name, org_id, logo_url, updated_at FROM vaults WHERE vault_id = $1",
        )
        .bind(vault_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    pub async fn list_deleted_vaults_for_user(
        &self,
        email: &str,
        org_ids: &[String],
    ) -> Result<Vec<(CloudVaultInfo, i64, i64, Option<String>)>> {
        // Return (vault_info, deleted_at, purge_after, deleted_by)
        // Only include vaults the user can restore (owner, explicit admin, or org admin for org-scoped vaults).
        let rows: Vec<(
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            Option<String>,
            i64,
            i64,
            i64,
            Option<String>,
        )> = sqlx::query_as(
            "SELECT v.vault_id, v.name, v.logo_url, v.fiscal_year_config, v.account_stages, v.calendar_domain_rules, v.slug, v.owner_email, v.org_id, v.updated_at,
                        COALESCE(v.deleted_at, 0) as deleted_at,
                        COALESCE(v.purge_after, 0) as purge_after,
                        v.deleted_by
                 FROM vaults v
                 WHERE v.deleted_at IS NOT NULL
                   AND (
                        LOWER(v.owner_email) = LOWER($1)
                        OR EXISTS(
                            SELECT 1 FROM vault_members vm
                            WHERE vm.vault_id = v.vault_id
                              AND LOWER(vm.email) = LOWER($1)
                              AND vm.can_admin = true
                        )
                        OR (
                            v.org_id = ANY($2)
                            AND EXISTS(
                                SELECT 1 FROM user_permissions up
                                WHERE LOWER(up.email) = LOWER($1)
                                  AND LOWER(up.org_id) = LOWER(v.org_id)
                                  AND up.can_admin = true
                            )
                        )
                   )",
        )
        .bind(email)
        .bind(org_ids)
        .fetch_all(&self.pool)
        .await?;

        let mut out = Vec::new();
        for (
            vault_id,
            name,
            logo_url,
            fiscal_year_config,
            account_stages,
            calendar_domain_rules,
            slug,
            owner_email,
            org_id,
            updated_at,
            deleted_at,
            purge_after,
            deleted_by,
        ) in rows
        {
            // Best-effort chunk_count for display.
            let chunk_count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM document_chunks dc
                 JOIN sync_metadata sm ON dc.id = sm.chunk_id
                 WHERE dc.vault_id = $1 AND sm.deleted = false",
            )
            .bind(&vault_id)
            .fetch_one(&self.pool)
            .await
            .unwrap_or(0);

            // Permission label for display only.
            let permission = if owner_email.eq_ignore_ascii_case(email) {
                "owner"
            } else {
                "admin"
            };

            out.push((
                CloudVaultInfo {
                    vault_id,
                    name,
                    logo_url,
                    fiscal_year_config: fiscal_year_config
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<FiscalYearConfig>(raw).ok()),
                    account_stages: account_stages
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()),
                    calendar_domain_rules: calendar_domain_rules
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<CalendarDomainRules>(raw).ok()),
                    slug,
                    owner_email,
                    org_id,
                    can_join_by_domain: false,
                    permission: permission.to_string(),
                    chunk_count,
                    last_modified: updated_at,
                },
                deleted_at,
                purge_after,
                deleted_by,
            ));
        }

        Ok(out)
    }

    /// Permanently purge vaults whose retention window has expired.
    ///
    /// This is a server-side hard delete that removes cloud data; clients should have
    /// already converged on the tombstone state.
    pub async fn purge_expired_soft_deleted_vaults(&self, limit: i64) -> Result<i64> {
        let now = Utc::now().timestamp();

        let vault_ids: Vec<String> = sqlx::query_scalar(
            "SELECT vault_id
             FROM vaults
             WHERE deleted_at IS NOT NULL
               AND purge_after IS NOT NULL
               AND purge_after <= $1
             ORDER BY purge_after ASC
             LIMIT $2",
        )
        .bind(now)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        let mut purged = 0i64;

        for vault_id in vault_ids {
            let mut tx = self.pool.begin().await?;

            // Remove chunks first (document_chunks does not have ON DELETE CASCADE in schema).
            sqlx::query("DELETE FROM document_chunks WHERE vault_id = $1")
                .bind(&vault_id)
                .execute(&mut *tx)
                .await
                .ok();

            // Remove vault row (FK cascades handle most vault_* tables).
            let result = sqlx::query("DELETE FROM vaults WHERE vault_id = $1")
                .bind(&vault_id)
                .execute(&mut *tx)
                .await?;

            tx.commit().await?;

            if result.rows_affected() > 0 {
                purged += 1;
                info!(vault_id = %vault_id, "Purged expired soft-deleted vault");
            }
        }

        Ok(purged)
    }

    pub async fn list_vault_members_with_profile(
        &self,
        vault_id: &str,
    ) -> Result<Vec<OrgUserProfile>> {
        let vault_org_id: Option<String> =
            sqlx::query_scalar("SELECT org_id FROM vaults WHERE vault_id = $1")
                .bind(vault_id)
                .fetch_optional(&self.pool)
                .await?
                .flatten();

        let rows: Vec<(
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
            bool,
            bool,
        )> = if let Some(org_id) = vault_org_id {
            // Org-scoped vault: include all org members (explicit + domain-based) alongside any explicit vault members.
            sqlx::query_as(
                "WITH explicit_vault_members AS (
                    SELECT
                        LOWER(TRIM(vm.email)) AS email_key,
                        TRIM(vm.email) AS email,
                        u.name AS name,
                        u.picture AS picture,
                        u.username AS username,
                        vm.can_read AS can_read,
                        vm.can_write AS can_write,
                        vm.can_admin AS can_admin
                    FROM vault_members vm
                    LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(vm.email))
                    WHERE vm.vault_id = $1
                      AND TRIM(vm.email) <> ''
                ),
                explicit_org_permissions AS (
                    SELECT
                        LOWER(TRIM(up.email)) AS email_key,
                        TRIM(up.email) AS email,
                        u.name AS name,
                        u.picture AS picture,
                        u.username AS username,
                        true AS can_read,
                        up.can_write AS can_write,
                        false AS can_admin
                    FROM user_permissions up
                    LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(up.email))
                    WHERE up.org_id = $2
                      AND TRIM(up.email) <> ''
                ),
                domain_members AS (
                    SELECT
                        LOWER(u.email) AS email_key,
                        u.email AS email,
                        u.name AS name,
                        u.picture AS picture,
                        u.username AS username,
                        true AS can_read,
                        BOOL_OR(od.auto_grant_write) AS can_write,
                        false AS can_admin
                    FROM users u
                    JOIN organization_domains od
                        ON od.org_id = $2
                       AND LOWER(SPLIT_PART(u.email, '@', 2)) = LOWER(od.domain)
                       AND od.auto_discover_vaults = true
                    WHERE u.blocked = false
                    GROUP BY LOWER(u.email), u.email, u.name, u.picture, u.username
                ),
                combined AS (
                    SELECT email_key, email, name, picture, username, can_read, can_write, can_admin FROM explicit_vault_members
                    UNION ALL
                    SELECT email_key, email, name, picture, username, can_read, can_write, can_admin FROM explicit_org_permissions
                    UNION ALL
                    SELECT email_key, email, name, picture, username, can_read, can_write, can_admin FROM domain_members
                ),
                dedup AS (
                    SELECT
                        email_key,
                        MAX(email) AS email,
                        MAX(NULLIF(TRIM(name), '')) AS name,
                        MAX(picture) AS picture,
                        MAX(NULLIF(TRIM(username), '')) AS username,
                        BOOL_OR(can_read) AS can_read,
                        BOOL_OR(can_write) AS can_write,
                        BOOL_OR(can_admin) AS can_admin
                    FROM combined
                    GROUP BY email_key
                )
                SELECT email, name, picture, username, can_read, can_write, can_admin
                FROM dedup
                ORDER BY LOWER(COALESCE(NULLIF(name, ''), email)), LOWER(email)",
            )
            .bind(vault_id)
            .bind(org_id)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as(
                "SELECT
                    LOWER(TRIM(vm.email)) AS email,
                    u.name AS name,
                    u.picture AS picture,
                    u.username AS username,
                    vm.can_read AS can_read,
                    vm.can_write AS can_write,
                    vm.can_admin AS can_admin
                 FROM vault_members vm
                 LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(vm.email))
                 WHERE vm.vault_id = $1
                   AND TRIM(vm.email) <> ''
                 ORDER BY LOWER(COALESCE(NULLIF(TRIM(u.name), ''), LOWER(TRIM(vm.email)))), LOWER(TRIM(vm.email))",
            )
            .bind(vault_id)
            .fetch_all(&self.pool)
            .await?
        };

        Ok(rows
            .into_iter()
            .map(
                |(email, name, picture, username, can_read, can_write, can_admin)| {
                    let normalized_email = email.trim().to_ascii_lowercase();
                    let trimmed_name = name.and_then(|value| {
                        if value.trim().is_empty() {
                            None
                        } else {
                            Some(value.trim().to_string())
                        }
                    });

                    let display_name = if let Some(value) = trimmed_name {
                        if value.to_ascii_lowercase() == normalized_email {
                            infer_display_name_from_email(&email).unwrap_or(email.clone())
                        } else {
                            value
                        }
                    } else {
                        infer_display_name_from_email(&email).unwrap_or(email.clone())
                    };

                    OrgUserProfile {
                        email,
                        name: display_name,
                        picture,
                        username: username.and_then(|value| {
                            let normalized = value.trim().to_ascii_lowercase();
                            if normalized.is_empty() {
                                None
                            } else {
                                Some(normalized)
                            }
                        }),
                        can_read,
                        can_write,
                        can_admin,
                    }
                },
            )
            .collect())
    }

    pub async fn add_vault_member(
        &self,
        vault_id: &str,
        email: &str,
        can_write: bool,
        can_admin: bool,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let normalized_email = self.ensure_pending_user(email, now).await?;

        sqlx::query(
            "INSERT INTO vault_members (vault_id, email, can_read, can_write, can_admin, created_at)
             VALUES ($1, $2, true, $3, $4, $5)
             ON CONFLICT (vault_id, email) DO UPDATE SET
                can_read = true,
                can_write = EXCLUDED.can_write,
                can_admin = EXCLUDED.can_admin",
        )
        .bind(vault_id)
        .bind(&normalized_email)
        .bind(can_write || can_admin)
        .bind(can_admin)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn remove_vault_member(&self, vault_id: &str, email: &str) -> Result<()> {
        let normalized_email = email.trim().to_ascii_lowercase();
        sqlx::query("DELETE FROM vault_members WHERE vault_id = $1 AND LOWER(email) = LOWER($2)")
            .bind(vault_id)
            .bind(&normalized_email)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    /// Get chunks from a vault since a given timestamp with pagination
    pub async fn get_vault_chunks_since(
        &self,
        vault_id: &str,
        since_timestamp: i64,
        limit: i64,
        offset: i64,
    ) -> Result<(Vec<DocumentChunk>, Vec<String>, i64, i64, bool)> {
        // Get total count of chunks matching the query
        let total_chunks: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_chunks dc
             JOIN sync_metadata sm ON dc.id = sm.chunk_id
             WHERE dc.vault_id = $1 AND sm.updated_at > $2 AND sm.deleted = false",
        )
        .bind(vault_id)
        .bind(since_timestamp)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(0);

        // Get updated/new chunks with embeddings (paginated)
        let rows = sqlx::query(
            "SELECT dc.id, dc.vault_id, dc.source_id, dc.file_path, dc.title, dc.heading,
                    dc.content, dc.chunk_index, dc.url, dc.created_at, dc.updated_at,
                    dc.created_by, dc.source_type, dc.source_name, dc.source_url, dc.embedding
             FROM document_chunks dc
             JOIN sync_metadata sm ON dc.id = sm.chunk_id
             WHERE dc.vault_id = $1 AND sm.updated_at > $2 AND sm.deleted = false
             ORDER BY sm.updated_at ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(since_timestamp)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        let chunks: Vec<DocumentChunk> = rows
            .into_iter()
            .map(|row| {
                let embedding: Option<Vec<f32>> = row.get("embedding");
                let stored_id: String = row.get("id");
                // Strip vault_id prefix from ID - server stores as "vault_id:chunk_id"
                // but client expects just "chunk_id"
                let client_id = stored_id
                    .strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&stored_id)
                    .to_string();
                DocumentChunk {
                    id: client_id,
                    vault_id: row.get("vault_id"),
                    source_id: row.get("source_id"),
                    file_path: row.get("file_path"),
                    title: row.get("title"),
                    heading: row.get("heading"),
                    content: row.get("content"),
                    chunk_index: row.get("chunk_index"),
                    url: row.get("url"),
                    created_at: row.get("created_at"),
                    updated_at: row.get("updated_at"),
                    created_by: row.get("created_by"),
                    source_type: row.get("source_type"),
                    source_name: row.get("source_name"),
                    source_url: row.get("source_url"),
                    embedding,
                }
            })
            .collect();

        // Deleted IDs are currently returned as a full set (not paginated).
        // Return them only on the first page to avoid resending a large payload
        // for every subsequent chunk page during snapshot pulls.
        let deleted_ids: Vec<String> = if offset == 0 {
            sqlx::query_scalar(
                "SELECT sm.chunk_id FROM sync_metadata sm
                 JOIN document_chunks dc ON sm.chunk_id = dc.id
                 WHERE dc.vault_id = $1 AND sm.updated_at > $2 AND sm.deleted = true",
            )
            .bind(vault_id)
            .bind(since_timestamp)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|id: String| {
                id.strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&id)
                    .to_string()
            })
            .collect()
        } else {
            Vec::new()
        };

        // Get server version
        let server_version: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(sm.updated_at), 0) FROM sync_metadata sm
             JOIN document_chunks dc ON sm.chunk_id = dc.id
             WHERE dc.vault_id = $1",
        )
        .bind(vault_id)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(0);

        // Calculate if there are more chunks to fetch
        let has_more = offset + (chunks.len() as i64) < total_chunks;

        Ok((chunks, deleted_ids, server_version, total_chunks, has_more))
    }

    /// Fetch specific (non-deleted) chunks by ID for a vault.
    ///
    /// `chunk_ids` are client IDs (unprefixed). Server stores chunks as "{vault_id}:{chunk_id}".
    pub async fn get_vault_chunks_by_ids(
        &self,
        vault_id: &str,
        chunk_ids: &[String],
    ) -> Result<Vec<DocumentChunk>> {
        if chunk_ids.is_empty() {
            return Ok(Vec::new());
        }

        let prefixed_ids: Vec<String> = chunk_ids
            .iter()
            .map(|id| format!("{}:{}", vault_id, id))
            .collect();

        let rows = sqlx::query(
            "SELECT dc.id, dc.vault_id, dc.source_id, dc.file_path, dc.title, dc.heading,\n                    dc.content, dc.chunk_index, dc.url, dc.created_at, dc.updated_at,\n                    dc.created_by, dc.source_type, dc.source_name, dc.source_url, dc.embedding\n             FROM document_chunks dc\n             JOIN sync_metadata sm ON dc.id = sm.chunk_id\n             WHERE dc.vault_id = $1 AND dc.id = ANY($2) AND sm.deleted = false",
        )
        .bind(vault_id)
        .bind(&prefixed_ids)
        .fetch_all(&self.pool)
        .await?;

        let chunks: Vec<DocumentChunk> = rows
            .into_iter()
            .map(|row| {
                let embedding: Option<Vec<f32>> = row.get("embedding");
                let stored_id: String = row.get("id");
                let client_id = stored_id
                    .strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&stored_id)
                    .to_string();
                DocumentChunk {
                    id: client_id,
                    vault_id: row.get("vault_id"),
                    source_id: row.get("source_id"),
                    file_path: row.get("file_path"),
                    title: row.get("title"),
                    heading: row.get("heading"),
                    content: row.get("content"),
                    chunk_index: row.get("chunk_index"),
                    url: row.get("url"),
                    created_at: row.get("created_at"),
                    updated_at: row.get("updated_at"),
                    created_by: row.get("created_by"),
                    source_type: row.get("source_type"),
                    source_name: row.get("source_name"),
                    source_url: row.get("source_url"),
                    embedding,
                }
            })
            .collect();

        Ok(chunks)
    }

    /// List source summaries for a vault from non-deleted chunks.
    pub async fn list_vault_sources(&self, vault_id: &str) -> Result<Vec<CloudSource>> {
        let rows: Vec<(String, String, String, String, i64, i64, i64, String)> = sqlx::query_as(
            "SELECT dc.source_id,
                    dc.vault_id,
                    COALESCE(MAX(dc.source_name), 'Cloud Source') as source_name,
                    COALESCE(MAX(dc.source_type), 'cloud') as source_type,
                    COUNT(*) as chunk_count,
                    MIN(dc.created_at) as created_at,
                    MAX(dc.updated_at) as updated_at,
                    COALESCE((ARRAY_AGG(dc.created_by ORDER BY dc.created_at ASC))[1], 'Unknown') as created_by
             FROM document_chunks dc
             LEFT JOIN sync_metadata sm ON dc.id = sm.chunk_id
                         WHERE dc.vault_id = $1
                             AND COALESCE(sm.deleted, false) = false
                             AND dc.source_id IS NOT NULL
                             AND dc.source_id <> ''
             GROUP BY dc.source_id, dc.vault_id
             ORDER BY MAX(dc.updated_at) DESC",
        )
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(
                |(
                    source_id,
                    vault_id,
                    source_name,
                    source_type,
                    chunk_count,
                    created_at,
                    updated_at,
                    created_by,
                )| CloudSource {
                    source_id,
                    vault_id,
                    source_name,
                    source_type,
                    chunk_count,
                    created_at,
                    updated_at,
                    created_by,
                },
            )
            .collect())
    }

    /// Get chunks for a single source in a vault with pagination.
    pub async fn get_vault_source_chunks(
        &self,
        vault_id: &str,
        source_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<(Vec<DocumentChunk>, i64, bool)> {
        let total_chunks: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM document_chunks dc
             LEFT JOIN sync_metadata sm ON dc.id = sm.chunk_id
             WHERE dc.vault_id = $1 AND dc.source_id = $2 AND COALESCE(sm.deleted, false) = false",
        )
        .bind(vault_id)
        .bind(source_id)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(0);

        let rows = sqlx::query(
            "SELECT dc.id, dc.vault_id, dc.source_id, dc.file_path, dc.title, dc.heading,
                    dc.content, dc.chunk_index, dc.url, dc.created_at, dc.updated_at,
                    dc.created_by, dc.source_type, dc.source_name, dc.source_url, dc.embedding
             FROM document_chunks dc
               LEFT JOIN sync_metadata sm ON dc.id = sm.chunk_id
               WHERE dc.vault_id = $1 AND dc.source_id = $2 AND COALESCE(sm.deleted, false) = false
             ORDER BY dc.chunk_index ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(source_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        let chunks: Vec<DocumentChunk> = rows
            .into_iter()
            .map(|row| {
                let embedding: Option<Vec<f32>> = row.get("embedding");
                let stored_id: String = row.get("id");
                let client_id = stored_id
                    .strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&stored_id)
                    .to_string();
                DocumentChunk {
                    id: client_id,
                    vault_id: row.get("vault_id"),
                    source_id: row.get("source_id"),
                    file_path: row.get("file_path"),
                    title: row.get("title"),
                    heading: row.get("heading"),
                    content: row.get("content"),
                    chunk_index: row.get("chunk_index"),
                    url: row.get("url"),
                    created_at: row.get("created_at"),
                    updated_at: row.get("updated_at"),
                    created_by: row.get("created_by"),
                    source_type: row.get("source_type"),
                    source_name: row.get("source_name"),
                    source_url: row.get("source_url"),
                    embedding,
                }
            })
            .collect();

        let has_more = offset + (chunks.len() as i64) < total_chunks;
        Ok((chunks, total_chunks, has_more))
    }

    /// Search vault chunks by cosine similarity against a query embedding.
    /// Returns top-N chunks sorted by descending similarity score.
    pub async fn search_vault_chunks_by_embedding(
        &self,
        vault_id: &str,
        query_embedding: &[f32],
        limit: i64,
    ) -> Result<Vec<(DocumentChunk, f64)>> {
        // Use SQL to compute cosine similarity: dot(a,b) / (|a| * |b|)
        // We pass the query embedding as a REAL[] parameter.
        let rows = sqlx::query(
            r#"
            WITH scored AS (
                SELECT dc.*,
                    (
                        SELECT SUM(qe * de)
                        FROM unnest($2::real[]) WITH ORDINALITY AS q(qe, idx)
                        JOIN unnest(dc.embedding) WITH ORDINALITY AS d(de, idx2) ON q.idx = d.idx2
                    ) / NULLIF(
                        sqrt((SELECT SUM(qe * qe) FROM unnest($2::real[]) AS q(qe)))
                        * sqrt((SELECT SUM(de * de) FROM unnest(dc.embedding) AS d(de))),
                        0
                    ) AS score
                FROM document_chunks dc
                LEFT JOIN sync_metadata sm ON dc.id = sm.chunk_id
                WHERE dc.vault_id = $1
                  AND COALESCE(sm.deleted, false) = false
                  AND dc.embedding IS NOT NULL
                  AND array_length(dc.embedding, 1) > 0
            )
            SELECT id, vault_id, source_id, file_path, title, heading,
                   content, chunk_index, url, created_at, updated_at,
                   created_by, source_type, source_name, source_url, score
            FROM scored
            WHERE score > 0.1
            ORDER BY score DESC
            LIMIT $3
            "#,
        )
        .bind(vault_id)
        .bind(query_embedding)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        let results: Vec<(DocumentChunk, f64)> = rows
            .into_iter()
            .map(|row| {
                let stored_id: String = row.get("id");
                let client_id = stored_id
                    .strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&stored_id)
                    .to_string();
                let score: f64 = row.get("score");
                let chunk = DocumentChunk {
                    id: client_id,
                    vault_id: row.get("vault_id"),
                    source_id: row.get("source_id"),
                    file_path: row.get("file_path"),
                    title: row.get("title"),
                    heading: row.get("heading"),
                    content: row.get("content"),
                    chunk_index: row.get("chunk_index"),
                    url: row.get("url"),
                    created_at: row.get("created_at"),
                    updated_at: row.get("updated_at"),
                    created_by: row.get("created_by"),
                    source_type: row.get("source_type"),
                    source_name: row.get("source_name"),
                    source_url: row.get("source_url"),
                    embedding: None, // Don't return embeddings in search results
                };
                (chunk, score)
            })
            .collect();

        Ok(results)
    }

    /// Check which chunks need to be uploaded (delta sync)
    /// Returns chunk IDs that either don't exist or have different content hashes
    pub async fn check_chunks_need_upload(
        &self,
        vault_id: &str,
        chunks: &[ChunkHashCheck],
    ) -> Result<CheckChunksResponse> {
        if chunks.is_empty() {
            return Ok(CheckChunksResponse {
                needs_upload: vec![],
                already_synced: 0,
            });
        }

        // Get existing chunk IDs and their content hashes for this vault
        let chunk_ids: Vec<&str> = chunks.iter().map(|c| c.id.as_str()).collect();

        // Build query to get existing chunks with their hashes
        // We prefix chunk IDs with vault_id when storing, so we need to check with prefix
        let prefixed_ids: Vec<String> = chunk_ids
            .iter()
            .map(|id| format!("{}:{}", vault_id, id))
            .collect();

        // Query for existing chunks and their hashes
        let existing: std::collections::HashMap<String, Option<String>> =
            sqlx::query_as::<_, (String, Option<String>)>(
                "SELECT id, content_hash FROM document_chunks
             WHERE id = ANY($1) AND vault_id = $2",
            )
            .bind(&prefixed_ids)
            .bind(vault_id)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|(id, hash)| {
                // Remove vault_id prefix from stored ID to match client ID
                let client_id = id
                    .strip_prefix(&format!("{}:", vault_id))
                    .unwrap_or(&id)
                    .to_string();
                (client_id, hash)
            })
            .collect();

        let mut needs_upload = Vec::new();
        let mut already_synced = 0;

        for check in chunks {
            match existing.get(&check.id) {
                Some(Some(existing_hash)) if existing_hash == &check.content_hash => {
                    // Hash matches, no need to upload
                    already_synced += 1;
                }
                _ => {
                    // Either doesn't exist or hash is different
                    needs_upload.push(check.id.clone());
                }
            }
        }

        Ok(CheckChunksResponse {
            needs_upload,
            already_synced,
        })
    }

    /// Upsert chunks into a vault (batched for performance)
    pub async fn upsert_vault_chunks(
        &self,
        vault_id: &str,
        chunks: Vec<DocumentChunkUpload>,
        user_email: &str,
    ) -> Result<i64> {
        let now = Utc::now().timestamp();
        let total_chunks = chunks.len();

        if total_chunks == 0 {
            return Ok(now);
        }

        info!("Upserting {} chunks to vault {}", total_chunks, vault_id);

        // Begin transaction
        let mut tx = self.pool.begin().await?;

        // Ensure vault exists
        sqlx::query(
            "INSERT INTO vaults (vault_id, name, owner_email, org_id, created_at, updated_at)
             VALUES ($1, $1, $2, NULL, $3, $3)
             ON CONFLICT (vault_id) DO NOTHING",
        )
        .bind(vault_id)
        .bind(user_email)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        // Ensure vault creator is a member with admin permissions
        sqlx::query(
            "INSERT INTO vault_members (vault_id, email, can_read, can_write, can_admin, created_at)
             VALUES ($1, $2, true, true, true, $3)
             ON CONFLICT (vault_id, email) DO UPDATE SET
                can_read = true,
                can_write = true,
                can_admin = true",
        )
        .bind(vault_id)
        .bind(user_email)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        // Process in batches - 250 chunks per batch (~1.5MB with embeddings)
        // Balanced for throughput while staying well under timeout limits
        const BATCH_SIZE: usize = 250;

        for (batch_idx, batch) in chunks.chunks(BATCH_SIZE).enumerate() {
            // Build a multi-row INSERT with VALUES (...), (...), ...
            let mut query = String::from(
                "INSERT INTO document_chunks
                 (id, vault_id, source_id, file_path, title, heading, content, chunk_index,
                  url, created_at, updated_at, created_by, source_type, source_name, source_url, embedding, content_hash)
                 VALUES "
            );

            let mut sync_query = String::from(
                "INSERT INTO sync_metadata (chunk_id, version, deleted, updated_at) VALUES ",
            );

            // 17 params per chunk for document_chunks
            for (i, _) in batch.iter().enumerate() {
                if i > 0 {
                    query.push_str(", ");
                    sync_query.push_str(", ");
                }
                let base = i * 17 + 1;
                query.push_str(&format!(
                    "(${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${}, ${})",
                    base, base+1, base+2, base+3, base+4, base+5, base+6, base+7,
                    base+8, base+9, base+10, base+11, base+12, base+13, base+14, base+15, base+16
                ));

                let sync_base = i * 2 + 1;
                sync_query.push_str(&format!("(${}, 1, false, ${})", sync_base, sync_base + 1));
            }

            query.push_str(
                " ON CONFLICT (id) DO UPDATE SET
                    file_path = EXCLUDED.file_path,
                    title = EXCLUDED.title,
                    heading = EXCLUDED.heading,
                    content = EXCLUDED.content,
                    chunk_index = EXCLUDED.chunk_index,
                    url = EXCLUDED.url,
                    updated_at = EXCLUDED.updated_at,
                    source_type = EXCLUDED.source_type,
                    source_name = EXCLUDED.source_name,
                    source_url = EXCLUDED.source_url,
                    embedding = COALESCE(EXCLUDED.embedding, document_chunks.embedding),
                    content_hash = EXCLUDED.content_hash",
            );

            sync_query.push_str(
                " ON CONFLICT (chunk_id) DO UPDATE SET
                    version = sync_metadata.version + 1,
                    deleted = false,
                    updated_at = EXCLUDED.updated_at",
            );

            // Build the query with all bindings
            let mut doc_query = sqlx::query(&query);
            let mut sync_ids: Vec<String> = Vec::with_capacity(batch.len());

            for chunk in batch {
                let chunk_id = format!("{}:{}", vault_id, chunk.id);
                sync_ids.push(chunk_id.clone());

                let embedding: Option<Vec<f32>> = chunk
                    .embedding
                    .clone()
                    .filter(|e| e.len() == EMBEDDING_DIMENSIONS);

                doc_query = doc_query
                    .bind(chunk_id)
                    .bind(vault_id)
                    .bind(&chunk.source_id)
                    .bind(&chunk.file_path)
                    .bind(&chunk.title)
                    .bind(&chunk.heading)
                    .bind(&chunk.content)
                    .bind(chunk.chunk_index)
                    .bind(&chunk.url)
                    .bind(now)
                    .bind(now)
                    .bind(user_email)
                    .bind(&chunk.source_type)
                    .bind(&chunk.source_name)
                    .bind(&chunk.source_url)
                    .bind(embedding)
                    .bind(&chunk.content_hash);
            }

            doc_query.execute(&mut *tx).await?;

            // Execute sync metadata insert
            let mut sync_q = sqlx::query(&sync_query);
            for chunk_id in &sync_ids {
                sync_q = sync_q.bind(chunk_id).bind(now);
            }
            sync_q.execute(&mut *tx).await?;

            if (batch_idx + 1) % 20 == 0 || batch_idx == 0 {
                debug!(
                    "Processed {}/{} chunks",
                    std::cmp::min((batch_idx + 1) * BATCH_SIZE, total_chunks),
                    total_chunks
                );
            }
        }

        // Update vault timestamp
        sqlx::query("UPDATE vaults SET updated_at = $2 WHERE vault_id = $1")
            .bind(vault_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        info!(
            "Successfully upserted {} chunks to vault {}",
            total_chunks, vault_id
        );
        Ok(now)
    }

    /// Update source metadata (name) for all chunks belonging to a source in a vault
    /// This enables bidirectional sync - local name changes can be pushed to cloud
    ///
    /// NOTE: We intentionally do NOT bump sync_metadata.version here. This is a metadata-only
    /// change that doesn't require other clients to re-download all chunks. New syncs will
    /// get the updated name, existing clients keep their data without massive re-syncs.
    pub async fn update_source_metadata(
        &self,
        vault_id: &str,
        source_id: &str,
        source_name: &str,
    ) -> Result<(i64, usize)> {
        let now = Utc::now().timestamp();

        // Update source_name on all chunks for this source in this vault
        // We don't bump sync_metadata versions - this is metadata only, not content
        let result = sqlx::query(
            "UPDATE document_chunks
             SET source_name = $3
             WHERE vault_id = $1 AND source_id = $2",
        )
        .bind(vault_id)
        .bind(source_id)
        .bind(source_name)
        .execute(&self.pool)
        .await?;

        let affected = result.rows_affected() as usize;

        info!(
            "Updated source metadata for {}/{}: name='{}', affected {} chunks",
            vault_id, source_id, source_name, affected
        );
        Ok((now, affected))
    }

    /// Delete all chunks for a source in a vault
    pub async fn delete_vault_source(
        &self,
        vault_id: &str,
        source_id: &str,
    ) -> Result<(i64, usize)> {
        let now = Utc::now().timestamp();
        let mut tx = self.pool.begin().await?;

        // Get chunk IDs
        let chunk_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM document_chunks WHERE vault_id = $1 AND source_id = $2",
        )
        .bind(vault_id)
        .bind(source_id)
        .fetch_all(&mut *tx)
        .await?;

        let count = chunk_ids.len();

        // Soft delete
        for chunk_id in &chunk_ids {
            sqlx::query(
                "UPDATE sync_metadata SET deleted = true, version = version + 1, updated_at = $2
                 WHERE chunk_id = $1",
            )
            .bind(chunk_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Update vault timestamp
        sqlx::query("UPDATE vaults SET updated_at = $2 WHERE vault_id = $1")
            .bind(vault_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok((now, count))
    }

    // ========================================================================
    // Organization Methods
    // ========================================================================

    pub async fn has_read_permission(&self, email: &str, org_id: &str) -> Result<bool> {
        let result: Option<bool> = sqlx::query_scalar(
            "SELECT can_read FROM user_permissions WHERE LOWER(email) = LOWER($1) AND LOWER(org_id) = LOWER($2)",
        )
        .bind(email)
        .bind(org_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(result.unwrap_or(false))
    }

    pub async fn has_write_permission(&self, email: &str, org_id: &str) -> Result<bool> {
        let result: Option<bool> = sqlx::query_scalar(
            "SELECT (can_write OR can_admin) FROM user_permissions WHERE LOWER(email) = LOWER($1) AND LOWER(org_id) = LOWER($2)",
        )
        .bind(email)
        .bind(org_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(result.unwrap_or(false))
    }

    pub async fn has_admin_permission(&self, email: &str, org_id: &str) -> Result<bool> {
        let result: Option<bool> = sqlx::query_scalar(
            "SELECT can_admin FROM user_permissions WHERE LOWER(email) = LOWER($1) AND LOWER(org_id) = LOWER($2)",
        )
        .bind(email)
        .bind(org_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(result.unwrap_or(false))
    }

    pub async fn get_user_organizations(&self, email: &str) -> Result<Vec<String>> {
        let org_ids: Vec<String> = sqlx::query_scalar(
            "SELECT org_id FROM user_permissions WHERE LOWER(email) = LOWER($1) AND (can_read = true OR can_write = true OR can_admin = true)",
        )
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        Ok(org_ids)
    }

    /// Get user's organizations with permission info
    pub async fn get_user_organizations_with_info(
        &self,
        email: &str,
    ) -> Result<Vec<OrganizationInfo>> {
        let rows: Vec<(String, String, bool, bool, bool)> = sqlx::query_as(
            "SELECT
                up.org_id,
                COALESCE(NULLIF(o.name, ''), up.org_id) AS name,
                up.can_read,
                up.can_write,
                up.can_admin
             FROM user_permissions up
             LEFT JOIN organizations o ON o.id = up.org_id
             WHERE LOWER(up.email) = LOWER($1) AND up.can_read = true
             ORDER BY LOWER(COALESCE(NULLIF(o.name, ''), up.org_id)), LOWER(up.org_id)",
        )
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|(id, name, _can_read, can_write, can_admin)| {
                let permission = if can_admin {
                    "admin".to_string()
                } else if can_write {
                    "write".to_string()
                } else {
                    "read".to_string()
                };
                OrganizationInfo {
                    id,
                    name,
                    permission,
                }
            })
            .collect())
    }

    pub async fn create_organization(&self, id: &str, name: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO organizations (id, name, created_at) VALUES ($1, $2, $3)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(id)
        .bind(name)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn add_user_permission(
        &self,
        email: &str,
        org_id: &str,
        can_read: bool,
        can_write: bool,
        can_admin: bool,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let normalized_email = self.ensure_pending_user(email, now).await?;

        sqlx::query(
            "INSERT INTO user_permissions (email, org_id, can_read, can_write, can_admin, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (email, org_id) DO UPDATE SET
                can_read = EXCLUDED.can_read,
                can_write = EXCLUDED.can_write,
                can_admin = EXCLUDED.can_admin"
        )
        .bind(&normalized_email)
        .bind(org_id)
        .bind(can_read)
        .bind(can_write)
        .bind(can_admin)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn add_organization_domain(
        &self,
        domain: &str,
        org_id: &str,
        auto_grant_write: bool,
        auto_discover_vaults: bool,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO organization_domains (domain, org_id, auto_grant_write, auto_discover_vaults, created_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (domain) DO UPDATE SET
                org_id = EXCLUDED.org_id,
                auto_grant_write = EXCLUDED.auto_grant_write,
                auto_discover_vaults = EXCLUDED.auto_discover_vaults",
        )
        .bind(domain)
        .bind(org_id)
        .bind(auto_grant_write)
        .bind(auto_discover_vaults)
        .bind(now)
        .execute(&self.pool)
        .await?;

        debug!(domain = %domain, org_id = %org_id, "Added domain mapping");
        Ok(())
    }

    pub async fn auto_provision_user_by_domain(&self, email: &str) -> Result<Vec<String>> {
        let domain = email
            .split('@')
            .nth(1)
            .ok_or_else(|| anyhow::anyhow!("Invalid email format"))?;

        let domain_mappings: Vec<(String, bool, bool)> = sqlx::query_as(
            "SELECT org_id, auto_grant_write, auto_discover_vaults
             FROM organization_domains
             WHERE domain = $1",
        )
        .bind(domain)
        .fetch_all(&self.pool)
        .await?;

        let mut provisioned_orgs = Vec::new();
        let now = Utc::now().timestamp();

        for (org_id, auto_grant_write, _auto_discover_vaults) in domain_mappings {
            let has_permission = self.has_read_permission(email, &org_id).await?;

            if !has_permission {
                sqlx::query(
                    "INSERT INTO user_permissions (email, org_id, can_read, can_write, can_admin, created_at)
                     VALUES ($1, $2, true, $3, false, $4)
                     ON CONFLICT (email, org_id) DO NOTHING"
                )
                .bind(email)
                .bind(&org_id)
                .bind(auto_grant_write)
                .bind(now)
                .execute(&self.pool)
                .await?;

                debug!(
                    org_id = %org_id,
                    auto_write = auto_grant_write,
                    "Auto-provisioned user access by domain"
                );
            }
            provisioned_orgs.push(org_id);
        }

        Ok(provisioned_orgs)
    }

    pub async fn list_organization_users(&self, org_id: &str) -> Result<Vec<UserPermission>> {
        let users: Vec<UserPermission> =
            sqlx::query_as::<_, (String, String, bool, bool, bool, i64)>(
                "SELECT email, org_id, can_read, can_write, can_admin, created_at
             FROM user_permissions WHERE org_id = $1",
            )
            .bind(org_id)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(email, org_id, can_read, can_write, can_admin, created_at)| UserPermission {
                    email,
                    org_id,
                    can_read,
                    can_write,
                    can_admin,
                    created_at,
                },
            )
            .collect();

        Ok(users)
    }

    pub async fn list_org_users_with_profile(&self, org_id: &str) -> Result<Vec<OrgUserProfile>> {
        let rows: Vec<(String, Option<String>, Option<String>, Option<String>, bool, bool, bool)> = sqlx::query_as(
            "WITH explicit_permissions AS (
                SELECT
                    LOWER(TRIM(up.email)) AS email_key,
                    TRIM(up.email) AS email,
                    u.name AS name,
                    u.picture AS picture,
                    u.username AS username,
                    up.can_read AS can_read,
                    up.can_write AS can_write,
                    up.can_admin AS can_admin
                FROM user_permissions up
                LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(up.email))
                WHERE up.org_id = $1
                  AND TRIM(up.email) <> ''
            ),
            normalized_permissions AS (
                SELECT
                    email_key,
                    email_key AS email,
                    MAX(NULLIF(TRIM(name), '')) AS name,
                    MAX(picture) AS picture,
                    MAX(NULLIF(TRIM(username), '')) AS username,
                    BOOL_OR(can_read) AS can_read,
                    BOOL_OR(can_write) AS can_write,
                    BOOL_OR(can_admin) AS can_admin
                FROM explicit_permissions
                GROUP BY email_key
            ),
            domain_members AS (
                SELECT
                    LOWER(u.email) AS email_key,
                    u.email AS email,
                    u.name AS name,
                    u.picture AS picture,
                    u.username AS username,
                    true AS can_read,
                    BOOL_OR(od.auto_grant_write) AS can_write,
                    false AS can_admin
                FROM users u
                JOIN organization_domains od
                    ON od.org_id = $1
                   AND LOWER(SPLIT_PART(u.email, '@', 2)) = LOWER(od.domain)
                WHERE u.blocked = false
                  AND NOT EXISTS (
                      SELECT 1
                                            FROM normalized_permissions np
                                            WHERE np.email_key = LOWER(u.email)
                  )
                GROUP BY LOWER(u.email), u.email, u.name, u.picture, u.username
            )
            SELECT email, name, picture, username, can_read, can_write, can_admin
            FROM (
                                SELECT email_key, email, name, picture, username, can_read, can_write, can_admin FROM normalized_permissions
                UNION ALL
                SELECT email_key, email, name, picture, username, can_read, can_write, can_admin FROM domain_members
            ) combined
            ORDER BY LOWER(COALESCE(NULLIF(name, ''), email)), LOWER(email)",
        )
        .bind(org_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(
                |(email, name, picture, username, can_read, can_write, can_admin)| {
                    let normalized_email = email.trim().to_ascii_lowercase();
                    let trimmed_name = name.and_then(|value| {
                        if value.trim().is_empty() {
                            None
                        } else {
                            Some(value.trim().to_string())
                        }
                    });

                    let display_name = if let Some(value) = trimmed_name {
                        if value.to_ascii_lowercase() == normalized_email {
                            infer_display_name_from_email(&email).unwrap_or(email.clone())
                        } else {
                            value
                        }
                    } else {
                        infer_display_name_from_email(&email).unwrap_or(email.clone())
                    };

                    OrgUserProfile {
                        email,
                        name: display_name,
                        picture,
                        username: username.and_then(|value| {
                            let normalized = value.trim().to_ascii_lowercase();
                            if normalized.is_empty() {
                                None
                            } else {
                                Some(normalized)
                            }
                        }),
                        can_read,
                        can_write,
                        can_admin,
                    }
                },
            )
            .collect())
    }

    // ========================================================================
    // Email Download Request Methods
    // ========================================================================

    pub async fn record_email_download_request(&self, email: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query("INSERT INTO email_download_requests (email, created_at) VALUES ($1, $2)")
            .bind(email)
            .bind(now)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    pub async fn claim_pending_email_notifications(
        &self,
        limit: i64,
    ) -> Result<Vec<EmailNotificationDelivery>> {
        let now = Utc::now().timestamp();
        let deliveries = sqlx::query_as::<_, EmailNotificationDelivery>(
            "WITH candidates AS (
                SELECT event_key
                FROM email_notification_deliveries
                WHERE (status IN ('pending', 'failed')
                       OR (status = 'sending' AND updated_at <= $1 - 300))
                  AND next_attempt_at <= $1
                  AND attempts < 5
                ORDER BY created_at ASC
                LIMIT $2
                FOR UPDATE SKIP LOCKED
             )
             UPDATE email_notification_deliveries AS delivery
             SET status = 'sending', attempts = delivery.attempts + 1, updated_at = $1
             FROM candidates
             WHERE delivery.event_key = candidates.event_key
             RETURNING delivery.event_key, delivery.notification_type,
                       delivery.recipient_email, delivery.payload, delivery.attempts",
        )
        .bind(now)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?;

        Ok(deliveries)
    }

    pub async fn mark_email_notification_sent(&self, event_key: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "UPDATE email_notification_deliveries
             SET status = 'sent', sent_at = $2, updated_at = $2, last_error = NULL
             WHERE event_key = $1",
        )
        .bind(event_key)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn mark_email_notification_skipped(&self, event_key: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "UPDATE email_notification_deliveries
             SET status = 'skipped', updated_at = $2,
                 last_error = 'Disabled by recipient preference'
             WHERE event_key = $1 AND status = 'sending'",
        )
        .bind(event_key)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn get_email_notification_preferences(
        &self,
        email: &str,
    ) -> Result<EmailNotificationPreferences> {
        Ok(sqlx::query_as::<_, EmailNotificationPreferences>(
            "SELECT enabled, task_assigned, account_comments
             FROM email_notification_preferences
             WHERE LOWER(email) = LOWER($1)",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await?
        .unwrap_or(EmailNotificationPreferences {
            enabled: true,
            task_assigned: true,
            account_comments: true,
        }))
    }

    pub async fn upsert_email_notification_preferences(
        &self,
        email: &str,
        preferences: &EmailNotificationPreferences,
    ) -> Result<EmailNotificationPreferences> {
        let now = Utc::now().timestamp();
        sqlx::query_as::<_, EmailNotificationPreferences>(
            "INSERT INTO email_notification_preferences
             (email, enabled, task_assigned, account_comments, updated_at)
             VALUES (LOWER($1), $2, $3, $4, $5)
             ON CONFLICT (email) DO UPDATE SET
                enabled = EXCLUDED.enabled,
                task_assigned = EXCLUDED.task_assigned,
                account_comments = EXCLUDED.account_comments,
                updated_at = EXCLUDED.updated_at
             RETURNING enabled, task_assigned, account_comments",
        )
        .bind(email.trim())
        .bind(preferences.enabled)
        .bind(preferences.task_assigned)
        .bind(preferences.account_comments)
        .bind(now)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    pub async fn is_email_notification_enabled(
        &self,
        delivery: &EmailNotificationDelivery,
    ) -> Result<bool> {
        let preferences = self
            .get_email_notification_preferences(&delivery.recipient_email)
            .await?;
        Ok(preferences.enabled
            && match delivery.notification_type.as_str() {
                "task_assigned" => preferences.task_assigned,
                "account_comment" => preferences.account_comments && sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(
                        SELECT 1 FROM email_notification_deliveries d
                        JOIN vaults v ON v.vault_id = COALESCE(d.payload->>'vault_id', (
                            SELECT min(c.vault_id) FROM vault_account_comments c
                            WHERE c.account_id = d.payload->>'account_id'
                              AND d.event_key = 'account_comment:' || c.id || ':' || d.recipient_email
                            HAVING count(DISTINCT c.vault_id) = 1
                        ))
                        WHERE d.event_key = $1 AND d.status = 'sending'
                          AND v.deleted_at IS NULL AND v.comment_emails_enabled)",
                )
                .bind(&delivery.event_key)
                .fetch_one(&self.pool)
                .await?,
                _ => false,
            })
    }

    async fn enqueue_account_comment_notifications(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        actor_email: &str,
        vault_id: &str,
        account_id: &str,
        comment_id: &str,
        comment_content: &str,
        now: i64,
    ) -> Result<()> {
        let account: Option<(String, Option<String>, Option<String>, Option<String>)> =
            sqlx::query_as(
                "SELECT name, slug, domain, assignees
             FROM vault_accounts
             WHERE id = $1 AND vault_id = $2 AND deleted = false
             LIMIT 1",
            )
            .bind(account_id)
            .bind(vault_id)
            .fetch_optional(&mut **tx)
            .await?;
        let Some((account_name, account_slug, account_domain, assignees_json)) = account else {
            return Ok(());
        };

        let actor_normalized = actor_email.trim().to_ascii_lowercase();
        let recipients = parse_assignees(assignees_json)
            .into_iter()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty() && value != &actor_normalized)
            .collect::<std::collections::BTreeSet<_>>();
        if recipients.is_empty() {
            return Ok(());
        }

        let actor_name: String = sqlx::query_scalar(
            "SELECT COALESCE(NULLIF(name, ''), email) FROM users
             WHERE LOWER(email) = LOWER($1)",
        )
        .bind(actor_email)
        .fetch_optional(&mut **tx)
        .await?
        .or_else(|| infer_display_name_from_email(actor_email))
        .unwrap_or_else(|| actor_email.to_string());
        // Serialize enqueue with the admin switch so a concurrent mute can cancel this delivery.
        let vault: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT name, slug FROM vaults WHERE vault_id = $1 AND deleted_at IS NULL
             AND comment_emails_enabled FOR SHARE",
        )
        .bind(vault_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((vault_name, vault_slug)) = vault else {
            return Ok(());
        };

        for recipient_email in recipients {
            let is_member: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM vault_members
                    WHERE vault_id = $1 AND LOWER(email) = LOWER($2)
                 )",
            )
            .bind(vault_id)
            .bind(&recipient_email)
            .fetch_one(&mut **tx)
            .await?;
            if !is_member {
                continue;
            }

            let payload = serde_json::to_value(AccountCommentEmailPayload {
                vault_id: vault_id.to_owned(),
                actor_name: actor_name.clone(),
                account_id: account_id.to_string(),
                account_name: account_name.clone(),
                account_slug: account_slug
                    .clone()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| slugify(&account_name)),
                account_domain: account_domain.clone(),
                comment_content: comment_content.to_string(),
                vault_name: vault_name.clone(),
                vault_slug: vault_slug
                    .clone()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| "workspace".to_string()),
            })?;
            let event_key = format!("account_comment:{comment_id}:{recipient_email}");
            sqlx::query(
                "INSERT INTO email_notification_deliveries
                 (event_key, notification_type, recipient_email, payload, status,
                  attempts, next_attempt_at, created_at, updated_at)
                 VALUES ($1, 'account_comment', $2, $3, 'pending', 0, $4, $4, $4)
                 ON CONFLICT (event_key) DO NOTHING",
            )
            .bind(event_key)
            .bind(recipient_email)
            .bind(payload)
            .bind(now)
            .execute(&mut **tx)
            .await?;
        }

        Ok(())
    }

    pub async fn mark_email_notification_failed(
        &self,
        event_key: &str,
        attempts: i32,
        error: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        let retry_delay_seconds = match attempts {
            ..=1 => 60,
            2 => 5 * 60,
            3 => 30 * 60,
            _ => 2 * 60 * 60,
        };
        let safe_error: String = error.chars().take(1000).collect();
        sqlx::query(
            "UPDATE email_notification_deliveries
             SET status = 'failed', next_attempt_at = $2, updated_at = $3, last_error = $4
             WHERE event_key = $1 AND status = 'sending'",
        )
        .bind(event_key)
        .bind(now + retry_delay_seconds)
        .bind(now)
        .bind(safe_error)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    // ========================================================================
    // Organization Admin Methods
    // ========================================================================

    pub async fn get_organization(&self, org_id: &str) -> Result<Option<(String, String)>> {
        let result: Option<(String, String)> =
            sqlx::query_as("SELECT id, name FROM organizations WHERE id = $1")
                .bind(org_id)
                .fetch_optional(&self.pool)
                .await?;

        Ok(result)
    }

    pub async fn get_organization_domains(
        &self,
        org_id: &str,
    ) -> Result<Vec<(String, bool, bool)>> {
        let domains: Vec<(String, bool, bool)> = sqlx::query_as(
            "SELECT domain, auto_grant_write, auto_discover_vaults
             FROM organization_domains
             WHERE org_id = $1",
        )
        .bind(org_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(domains)
    }

    pub async fn get_organization_for_domain(&self, domain: &str) -> Result<Option<String>> {
        let org_id: Option<String> =
            sqlx::query_scalar("SELECT org_id FROM organization_domains WHERE domain = $1")
                .bind(domain)
                .fetch_optional(&self.pool)
                .await?;

        Ok(org_id)
    }

    pub async fn remove_organization_domain(&self, domain: &str) -> Result<()> {
        sqlx::query("DELETE FROM organization_domains WHERE domain = $1")
            .bind(domain)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    pub async fn remove_user_permission(&self, email: &str, org_id: &str) -> Result<()> {
        sqlx::query("DELETE FROM user_permissions WHERE email = $1 AND org_id = $2")
            .bind(email)
            .bind(org_id)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    pub async fn update_user_name(&self, email: &str, name: &str) -> Result<()> {
        let normalized_email = email.trim().to_lowercase();
        let normalized_name = name.trim();

        if normalized_email.is_empty() || normalized_name.is_empty() {
            anyhow::bail!("Email and name are required");
        }

        let now = Utc::now().timestamp();
        let generated_username = self
            .generate_unique_username_handle(&normalized_email)
            .await?;

        sqlx::query(
            "INSERT INTO users (id, email, name, username, auth_provider, blocked, created_at, last_login_at)
             VALUES ($1, $2, $3, $4, 'pending', false, $5, NULL)
             ON CONFLICT (email) DO UPDATE SET
                name = EXCLUDED.name",
        )
        .bind(Uuid::now_v7())
        .bind(&normalized_email)
        .bind(normalized_name)
        .bind(&generated_username)
        .bind(now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_sources(&self, org_id: &str) -> Result<Vec<CloudSource>> {
        let sources: Vec<CloudSource> =
            sqlx::query_as::<_, (String, String, String, String, i64, i64, i64, String)>(
                "SELECT DISTINCT dc.source_id, dc.vault_id,
                    COALESCE(dc.source_name, 'Unknown') as source_name,
                    COALESCE(dc.source_type, 'unknown') as source_type,
                    COUNT(*) as chunk_count,
                    MIN(dc.created_at) as created_at,
                    MAX(dc.updated_at) as updated_at,
                    COALESCE((ARRAY_AGG(dc.created_by ORDER BY dc.created_at ASC))[1], 'Unknown') as created_by
             FROM document_chunks dc
             JOIN vaults v ON dc.vault_id = v.vault_id
             WHERE v.org_id = $1
             GROUP BY dc.source_id, dc.vault_id, dc.source_name, dc.source_type",
            )
            .bind(org_id)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(
                    source_id,
                    vault_id,
                    source_name,
                    source_type,
                    chunk_count,
                    created_at,
                    updated_at,
                    created_by,
                )| {
                    CloudSource {
                        source_id,
                        vault_id,
                        source_name,
                        source_type,
                        chunk_count,
                        created_at,
                        updated_at,
                        created_by,
                    }
                },
            )
            .collect();

        Ok(sources)
    }

    pub async fn delete_source(&self, source_id: &str, org_id: &str) -> Result<i64> {
        let result = sqlx::query(
            "DELETE FROM document_chunks
             WHERE source_id = $1
             AND vault_id IN (SELECT vault_id FROM vaults WHERE org_id = $2)",
        )
        .bind(source_id)
        .bind(org_id)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() as i64)
    }

    // ========================================================================
    // User Methods
    // ========================================================================

    /// Get a user by email
    pub async fn get_user_by_email(&self, email: &str) -> Result<Option<User>> {
        let user: Option<User> = sqlx::query_as::<_, User>(
            "SELECT id, email, COALESCE(name, email) as name, username, role, picture, auth_provider,
                    access_status, access_source, access_expires_at, trial_started_at, converted_to_paid_at,
                    beta_invite_sent_at, blocked, is_super_admin, created_at, last_login_at
             FROM users WHERE email = $1",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await?;
        Ok(user)
    }

    /// Create or update a user on login
    /// Returns the user and whether they were newly created
    pub async fn upsert_user_on_login(
        &self,
        email: &str,
        name: &str,
        picture: Option<&str>,
        auth_provider: &str,
    ) -> Result<(User, bool)> {
        let now = Utc::now().timestamp();
        let trial_ends_at = now + DEFAULT_TRIAL_DAYS * SECONDS_PER_DAY;

        // Check if user exists
        let existing = self.get_user_by_email(email).await?;
        let is_new = existing.is_none();
        let generated_username = self.generate_unique_username_handle(email).await?;

        // Generate a new UUID v7 for new users (time-ordered for better indexing)
        let id = existing.clone().map(|u| u.id).unwrap_or_else(Uuid::now_v7);

        sqlx::query(
            "INSERT INTO users (id, email, name, username, picture, auth_provider, blocked,
                                created_at, last_login_at, access_status, access_source,
                                access_expires_at, trial_started_at)
             VALUES ($1, $2, $3, $4, $5, $6, false, $7, $7, 'trialing', 'trial', $8, $7)
             ON CONFLICT (email) DO UPDATE SET
                last_login_at = EXCLUDED.last_login_at,
            auth_provider = COALESCE(NULLIF(EXCLUDED.auth_provider, ''), users.auth_provider),
            name = CASE
                WHEN users.name IS NULL
                  OR BTRIM(users.name) = ''
                  OR LOWER(BTRIM(users.name)) = LOWER(BTRIM(users.email))
                THEN COALESCE(NULLIF(EXCLUDED.name, ''), users.name)
                ELSE users.name
            END,
            username = CASE
                WHEN users.username IS NULL OR BTRIM(users.username) = ''
                THEN EXCLUDED.username
                ELSE users.username
            END,
            picture = CASE
                WHEN users.picture IS NULL OR BTRIM(users.picture) = ''
                  OR (EXCLUDED.auth_provider = 'google'
                      AND users.picture ~* '^https://([a-z0-9-]+[.])*googleusercontent[.]com/')
                THEN COALESCE(NULLIF(BTRIM(EXCLUDED.picture), ''), users.picture)
                ELSE users.picture
            END",
        )
        .bind(id)
        .bind(email)
        .bind(name)
        .bind(
            existing
                .and_then(|value| value.username)
                .unwrap_or(generated_username),
        )
        .bind(picture)
        .bind(auth_provider)
        .bind(now)
        .bind(trial_ends_at)
        .execute(&self.pool)
        .await?;

        let user = self
            .get_user_by_email(email)
            .await?
            .ok_or_else(|| anyhow::anyhow!("Failed to retrieve user after upsert"))?;

        Ok((user, is_new))
    }

    pub async fn update_user_profile(
        &self,
        email: &str,
        name: &str,
        username: Option<&str>,
        role: Option<&str>,
        picture: Option<&str>,
    ) -> Result<User> {
        let normalized_email = email.trim().to_ascii_lowercase();
        let normalized_name = name.trim();

        if normalized_email.is_empty() || normalized_name.is_empty() {
            anyhow::bail!("Email and name are required");
        }

        let normalized_username = username
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(normalize_username_input)
            .unwrap_or_else(|| {
                format_username_handle(&username_slug_from_email(&normalized_email), None)
            });

        if !is_valid_username(&normalized_username) {
            anyhow::bail!(
                "Username can only contain lowercase letters, numbers, periods, underscores, and hyphens"
            );
        }
        let normalized_role = role.map(str::trim).filter(|value| !value.is_empty());
        let normalized_picture = picture.map(str::trim).filter(|value| !value.is_empty());

        let now = Utc::now().timestamp();

        let update_result = sqlx::query(
            "INSERT INTO users (id, email, name, username, role, picture, auth_provider, blocked, created_at, last_login_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'google', false, $7, $7)
             ON CONFLICT (email) DO UPDATE SET
                name = EXCLUDED.name,
                username = EXCLUDED.username,
            role = EXCLUDED.role,
                picture = EXCLUDED.picture",
        )
        .bind(Uuid::now_v7())
        .bind(&normalized_email)
        .bind(normalized_name)
        .bind(&normalized_username)
        .bind(normalized_role)
        .bind(normalized_picture)
        .bind(now)
        .execute(&self.pool)
        .await;

        if let Err(error) = update_result {
            if let sqlx::Error::Database(database_error) = &error {
                let message = database_error.message().to_ascii_lowercase();
                if message.contains("idx_users_username_ci_unique")
                    || message.contains("duplicate key") && message.contains("username")
                {
                    anyhow::bail!("That username is already taken");
                }
            }
            return Err(error.into());
        }

        self.get_user_by_email(&normalized_email)
            .await?
            .ok_or_else(|| anyhow::anyhow!("Failed to retrieve user profile after update"))
    }

    /// Check if a user has valid beta-source access (not expired, not blocked).
    /// Also returns true for super admins.
    pub async fn has_valid_beta_access(&self, email: &str) -> Result<bool> {
        let now = Utc::now().timestamp();
        let email_lower = email.to_lowercase();

        let result: Option<bool> = sqlx::query_scalar(
            "SELECT TRUE
             FROM users
             WHERE LOWER(email) = $1
               AND blocked = false
               AND (
                   is_super_admin = true
                   OR (access_source = 'beta'
                       AND access_status = 'active'
                       AND (access_expires_at IS NULL OR access_expires_at > $2))
               )",
        )
        .bind(&email_lower)
        .bind(now)
        .fetch_optional(&self.pool)
        .await?;

        Ok(result.unwrap_or(false))
    }

    /// Grant beta access to a user.
    /// If expires_at is None, beta access never expires.
    /// Preserves Stripe billing history if the user previously had a trial.
    pub async fn grant_beta_access(&self, email: &str, expires_at: Option<i64>) -> Result<()> {
        let now = Utc::now().timestamp();
        let email_lower = email.to_lowercase();

        // Compute status based on whether the supplied expiry is already past
        let status = match expires_at {
            Some(exp) if exp <= now => "expired",
            _ => "active",
        };

        // If user doesn't exist, create them with a generated ID
        let user_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE LOWER(email) = $1)")
                .bind(&email_lower)
                .fetch_one(&self.pool)
                .await?;

        if !user_exists {
            let id = Uuid::now_v7();
            let generated_username = self.generate_unique_username_handle(&email_lower).await?;
            sqlx::query(
                "INSERT INTO users (id, email, username, auth_provider, blocked, created_at,
                                    access_status, access_source, access_expires_at)
                 VALUES ($1, $2, $3, 'pending', false, $4, $5, 'beta', $6)",
            )
            .bind(id)
            .bind(&email_lower)
            .bind(&generated_username)
            .bind(now)
            .bind(status)
            .bind(expires_at)
            .execute(&self.pool)
            .await?;
        } else {
            sqlx::query(
                "UPDATE users
                 SET access_source = 'beta',
                     access_status = $3,
                     access_expires_at = $2
                 WHERE LOWER(email) = $1",
            )
            .bind(&email_lower)
            .bind(expires_at)
            .bind(status)
            .execute(&self.pool)
            .await?;
        }

        debug!(email = %email, expires_at = ?expires_at, "Granted beta access");
        Ok(())
    }

    /// Record that a beta invite email was sent to a user
    pub async fn record_beta_invite_sent(&self, email: &str) -> Result<()> {
        let now = Utc::now().timestamp();
        let email_lower = email.to_lowercase();

        sqlx::query("UPDATE users SET beta_invite_sent_at = $2 WHERE LOWER(email) = $1")
            .bind(&email_lower)
            .bind(now)
            .execute(&self.pool)
            .await?;

        debug!(email = %email, "Recorded beta invite sent");
        Ok(())
    }

    /// Revoke beta access from a user.
    /// Clears the access record. Stripe remains the source of truth for trial eligibility.
    pub async fn revoke_beta_access(&self, email: &str) -> Result<()> {
        let email_lower = email.to_lowercase();
        sqlx::query(
            "UPDATE users
             SET access_source = 'none',
                 access_status = 'inactive',
                 access_expires_at = NULL
             WHERE LOWER(email) = $1
               AND access_source = 'beta'",
        )
        .bind(&email_lower)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, "Revoked beta access");
        Ok(())
    }

    /// Block a user
    pub async fn block_user(&self, email: &str) -> Result<()> {
        sqlx::query("UPDATE users SET blocked = true WHERE LOWER(email) = LOWER($1)")
            .bind(email)
            .execute(&self.pool)
            .await?;

        debug!(email = %email, "Blocked user");
        Ok(())
    }

    /// Unblock a user
    pub async fn unblock_user(&self, email: &str) -> Result<()> {
        sqlx::query("UPDATE users SET blocked = false WHERE LOWER(email) = LOWER($1)")
            .bind(email)
            .execute(&self.pool)
            .await?;

        debug!(email = %email, "Unblocked user");
        Ok(())
    }

    /// List all users with optional limit
    pub async fn list_all_users(&self, limit: Option<i32>) -> Result<Vec<User>> {
        let limit_val = limit.unwrap_or(500) as i64;
        let users: Vec<User> = sqlx::query_as::<_, User>(
            "SELECT id, email, COALESCE(name, email) as name, username, role, picture, auth_provider,
                    access_status, access_source, access_expires_at, trial_started_at, converted_to_paid_at,
                    beta_invite_sent_at, blocked, is_super_admin, created_at, last_login_at
             FROM users ORDER BY last_login_at DESC NULLS LAST, created_at DESC LIMIT $1",
        )
        .bind(limit_val)
        .fetch_all(&self.pool)
        .await?;
        Ok(users)
    }

    /// Get total user count
    pub async fn get_user_count(&self) -> Result<i64> {
        let count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM users")
            .fetch_one(&self.pool)
            .await?;
        Ok(count.0)
    }

    /// Check if a user is a super admin
    pub async fn is_super_admin(&self, email: &str) -> Result<bool> {
        let result: Option<bool> =
            sqlx::query_scalar("SELECT is_super_admin FROM users WHERE email = $1")
                .bind(email)
                .fetch_optional(&self.pool)
                .await?;

        Ok(result.unwrap_or(false))
    }

    // ========================================================================
    // Bug Report Methods
    // ========================================================================

    /// Create a new bug report
    pub async fn create_bug_report(
        &self,
        created_by: &str,
        title: &str,
        description: &str,
        severity: Option<&str>,
        app_version: Option<&str>,
        context: Option<&str>,
    ) -> Result<BugReport> {
        let now = Utc::now().timestamp();
        let severity_value = severity
            .map(|s| s.to_lowercase())
            .unwrap_or_else(|| "medium".to_string());

        let row: (i64, String, String, String, String, Option<String>, Option<String>, String, i64) = sqlx::query_as(
            "INSERT INTO bug_reports (title, description, severity, status, app_version, context, created_by, created_at)
             VALUES ($1, $2, $3, 'open', $4, $5, $6, $7)
             RETURNING id, title, description, severity, status, app_version, context, created_by, created_at"
        )
        .bind(title)
        .bind(description)
        .bind(severity_value)
        .bind(app_version)
        .bind(context)
        .bind(created_by)
        .bind(now)
        .fetch_one(&self.pool)
        .await?;

        Ok(BugReport {
            id: row.0,
            title: row.1,
            description: row.2,
            severity: row.3,
            status: row.4,
            app_version: row.5,
            context: row.6,
            created_by: row.7,
            created_at: row.8,
        })
    }

    /// List bug reports for admins
    pub async fn list_bug_reports(
        &self,
        status: Option<&str>,
        limit: i64,
    ) -> Result<Vec<BugReport>> {
        let capped_limit = limit.clamp(1, 500);
        let rows: Vec<(
            i64,
            String,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
            String,
            i64,
        )> = if let Some(status_filter) = status {
            sqlx::query_as(
                "SELECT id, title, description, severity, status, app_version, context, created_by, created_at
                 FROM bug_reports
                 WHERE status = $1
                 ORDER BY created_at DESC
                 LIMIT $2"
            )
            .bind(status_filter.to_lowercase())
            .bind(capped_limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as(
                "SELECT id, title, description, severity, status, app_version, context, created_by, created_at
                 FROM bug_reports
                 ORDER BY created_at DESC
                 LIMIT $1"
            )
            .bind(capped_limit)
            .fetch_all(&self.pool)
            .await?
        };

        Ok(rows
            .into_iter()
            .map(
                |(
                    id,
                    title,
                    description,
                    severity,
                    status,
                    app_version,
                    context,
                    created_by,
                    created_at,
                )| BugReport {
                    id,
                    title,
                    description,
                    severity,
                    status,
                    app_version,
                    context,
                    created_by,
                    created_at,
                },
            )
            .collect())
    }

    /// Update bug status (admin only)
    pub async fn update_bug_status(&self, id: i64, status: &str) -> Result<()> {
        sqlx::query("UPDATE bug_reports SET status = $1 WHERE id = $2")
            .bind(status.to_lowercase())
            .bind(id)
            .execute(&self.pool)
            .await?;

        Ok(())
    }

    // ========================================================================
    // Stripe Customer Methods
    // ========================================================================

    /// Get Stripe customer ID for a user
    pub async fn get_customer_id(&self, email: &str) -> Result<Option<String>> {
        let result: Option<String> =
            sqlx::query_scalar("SELECT customer_id FROM stripe_customers WHERE email = $1")
                .bind(email)
                .fetch_optional(&self.pool)
                .await?;

        Ok(result)
    }

    /// Reverse lookup: email for a known Stripe customer_id. Used by webhook handlers
    /// when the event payload only carries the Stripe customer reference.
    pub async fn get_email_by_customer_id(&self, customer_id: &str) -> Result<Option<String>> {
        let result: Option<String> =
            sqlx::query_scalar("SELECT email FROM stripe_customers WHERE customer_id = $1 LIMIT 1")
                .bind(customer_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(result)
    }

    /// Upsert the email → customer_id mapping. Called from the
    /// `checkout.session.completed` webhook so subsequent Stripe lookups can find
    /// the customer without iterating the API.
    pub async fn upsert_stripe_customer(&self, email: &str, customer_id: &str) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        let email_lower = email.to_lowercase();
        sqlx::query(
            "INSERT INTO stripe_customers (email, customer_id, created_at, updated_at)
             VALUES ($1, $2, $3, $3)
             ON CONFLICT (email) DO UPDATE
                SET customer_id = EXCLUDED.customer_id,
                    updated_at = EXCLUDED.updated_at",
        )
        .bind(&email_lower)
        .bind(customer_id)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Mirror Stripe subscription state onto the `users.access_*` columns. Called by
    /// webhook handlers so `User::has_access_at` reflects the live entitlement without
    /// a Stripe API call.
    ///
    /// Mapping:
    /// - Stripe `trialing` → access_source='paid', access_status='trialing', expires=trial_end
    /// - Stripe `active`   → access_source='paid', access_status='active', expires=current_period_end
    /// - Anything else (paused, canceled, unpaid, past_due, incomplete) → access drops to free tier.
    ///
    /// We also stamp `trial_started_at` the first time we see a Stripe trial, and
    /// `converted_to_paid_at` the first time we see a paid `active`. These are audit timestamps.
    pub async fn apply_stripe_subscription(
        &self,
        email: &str,
        stripe_status: &str,
        current_period_end: Option<i64>,
        trial_end: Option<i64>,
    ) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        let email_lower = email.to_lowercase();

        let (access_source, access_status, access_expires_at) = match stripe_status {
            "trialing" if trial_end.is_some_and(|expires_at| expires_at > now) => {
                ("paid", "trialing", trial_end)
            }
            "active" if current_period_end.is_some_and(|expires_at| expires_at > now) => {
                ("paid", "active", current_period_end)
            }
            "trialing" => ("paid", "expired", trial_end),
            "active" => ("paid", "expired", current_period_end),
            // Everything else lands the user on the free tier. Stripe subscription
            // history, not these audit timestamps, determines future trial eligibility.
            _ => ("none", "inactive", None),
        };

        sqlx::query(
            "UPDATE users
             SET access_source = $2,
                 access_status = $3,
                 access_expires_at = $4,
                 trial_started_at = CASE
                     WHEN $3 = 'trialing' AND trial_started_at IS NULL THEN $5
                     ELSE trial_started_at
                 END,
                 converted_to_paid_at = CASE
                     WHEN $3 = 'active' AND converted_to_paid_at IS NULL THEN $5
                     ELSE converted_to_paid_at
                 END
             WHERE LOWER(email) = $1",
        )
        .bind(&email_lower)
        .bind(access_source)
        .bind(access_status)
        .bind(access_expires_at)
        .bind(now)
        .execute(&self.pool)
        .await?;

        debug!(
            email = %email_lower,
            stripe_status,
            access_source,
            access_status,
            "Applied Stripe subscription state",
        );
        Ok(())
    }

    /// Record a Stripe webhook event and return whether it was the first time we saw it.
    /// Idempotent inserts let us safely re-process retried deliveries.
    pub async fn record_stripe_webhook_event(
        &self,
        event_id: &str,
        event_type: &str,
    ) -> Result<bool> {
        let now = chrono::Utc::now().timestamp();
        let result = sqlx::query(
            "INSERT INTO stripe_webhook_events (event_id, event_type, received_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (event_id) DO NOTHING",
        )
        .bind(event_id)
        .bind(event_type)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    // ========================================================================
    // User Data Sync Methods
    // ========================================================================

    async fn get_accessible_vault_ids(&self, email: &str) -> Result<Vec<String>> {
        let org_ids = self.get_user_organizations(email).await?;
        let mut vault_ids = self
            .list_user_vaults(email, &org_ids, &org_ids)
            .await?
            .into_iter()
            .map(|v| v.vault_id)
            .collect::<Vec<_>>();
        vault_ids.sort();
        vault_ids.dedup();
        Ok(vault_ids)
    }

    /// Find an account in a specific vault by normalized domain.
    ///
    /// This lookup is vault-scoped (not user-visibility-scoped) and is intended
    /// for authoritative domain resolution flows (e.g. calendar auto-linking)
    /// where we must avoid duplicate account creation for the same company.
    pub async fn find_vault_account_by_normalized_domain(
        &self,
        vault_id: &str,
        email_domain: &str,
    ) -> Result<Option<CloudAccount>> {
        let normalized_email_domain = normalize_account_domain(email_domain);
        if normalized_email_domain.is_empty() {
            return Ok(None);
        }

        let rows: Vec<(
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, name, domain, industry, stage, disqualified_reason, estimated_deal_size,
                    people_overrides, custom_properties, assignees, vault_id, created_at, updated_at
             FROM vault_accounts
             WHERE vault_id = $1
               AND deleted = false
               AND domain IS NOT NULL
             ORDER BY updated_at DESC",
        )
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        for (
            id,
            name,
            domain,
            industry,
            stage,
            disqualified_reason,
            estimated_deal_size,
            people_overrides,
            custom_properties,
            assignees,
            vault_id,
            created_at,
            updated_at,
        ) in rows
        {
            let Some(stored_domain_raw) = domain.clone() else {
                continue;
            };

            if !account_domains_match(&normalized_email_domain, &stored_domain_raw) {
                continue;
            }

            return Ok(Some(CloudAccount {
                id,
                name: name.clone(),
                slug: None, // domain-match lookup doesn't need slug; it will be set on sync
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority: None,
                people_overrides,
                custom_properties,
                assignees: parse_assignees(assignees),
                vault_id,
                created_at,
                updated_at,
            }));
        }

        Ok(None)
    }

    /// Get user data (accounts, notes, sessions, transcriptions, etc.) since a given timestamp.
    /// Phase 1 visibility:
    /// - Accounts: readable workspace accounts
    /// - Sessions: owner or explicitly shared within accessible vaults
    /// - Dependent entities inherit visibility from their parent account/session
    pub async fn get_user_data_since(&self, email: &str, since: i64) -> Result<UserDataSync> {
        let accessible_vault_ids = self.get_accessible_vault_ids(email).await?;

        self.get_user_data_for_vault_scope(email, since, accessible_vault_ids, false)
            .await
    }

    /// Return the exact data an owning user can see inside one workspace.
    /// This is used only by the separately-authorized super-admin read route;
    /// keeping the vault scope explicit prevents an admin snapshot from
    /// accidentally including the owner's other workspaces.
    pub async fn get_workspace_owner_data_since(
        &self,
        vault_id: &str,
        since: i64,
    ) -> Result<UserDataSync> {
        let owner_email: Option<String> = sqlx::query_scalar(
            "SELECT owner_email
             FROM vaults
             WHERE vault_id = $1
               AND deleted_at IS NULL",
        )
        .bind(vault_id)
        .fetch_optional(&self.pool)
        .await?;

        let owner_email = owner_email
            .ok_or_else(|| anyhow::anyhow!("Workspace not found or archived: {vault_id}"))?;

        self.get_user_data_for_vault_scope(&owner_email, since, vec![vault_id.to_string()], false)
            .await
    }

    /// A bounded first paint preview, deliberately without a sync checkpoint.
    /// Authorization is identical to the full pull, narrowed to one workspace.
    pub async fn get_user_data_bootstrap(
        &self,
        email: &str,
        vault_id: &str,
    ) -> Result<UserDataSync> {
        self.get_user_data_for_vault_scope(email, 0, vec![vault_id.to_string()], true)
            .await
    }

    async fn get_user_data_for_vault_scope(
        &self,
        email: &str,
        since: i64,
        accessible_vault_ids: Vec<String>,
        bootstrap: bool,
    ) -> Result<UserDataSync> {
        // Accounts are readable by workspace members independently of assignment.
        // Bootstrap bounds the preview size without changing full-sync visibility.
        let visible_account_ids: Vec<String> = sqlx::query_scalar(
            "SELECT a.id
             FROM vault_accounts a
             WHERE a.vault_id = ANY($1)
               AND a.deleted = false
             ORDER BY a.updated_at DESC, a.id
             LIMIT $2",
        )
        .bind(&accessible_vault_ids)
        .bind(if bootstrap { Some(100_i64) } else { None })
        .fetch_all(&self.pool)
        .await?;

        let visible_session_ids: Vec<String> = sqlx::query_scalar(
            "SELECT s.id
             FROM vault_sessions s
             WHERE s.vault_id = ANY($1)
               AND s.deleted = false
               AND (
                    LOWER(s.owner_email) = LOWER($2)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($2)
                    )
               )
             ORDER BY s.updated_at DESC, s.id
             LIMIT $3",
        )
        .bind(&accessible_vault_ids)
        .bind(email)
        .bind(if bootstrap { Some(100_i64) } else { None })
        .fetch_all(&self.pool)
        .await?;

        // Get accounts updated since timestamp
        let accounts: Vec<CloudAccount> = sqlx::query_as::<_, (String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, i64, i64)>(
                        "SELECT id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at
             FROM vault_accounts
             WHERE id = ANY($1)
               AND updated_at > $2
               AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(&visible_account_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|(id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at)| {
            CloudAccount {
                id,
                name,
                slug,
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority,
                people_overrides,
                custom_properties,
                assignees: parse_assignees(assignees),
                vault_id,
                created_at,
                updated_at,
            }
        })
        .collect();

        // Get account notes updated since timestamp
        let account_notes: Vec<CloudAccountNote> = if bootstrap {
            Vec::new()
        } else {
            sqlx::query_as::<
                _,
                (
                    String,
                    String,
                    Option<String>,
                    String,
                    Option<Value>,
                    i64,
                    i64,
                ),
            >(
                "SELECT id, account_id, title, content, crdt_state, created_at, updated_at
                 FROM vault_account_notes
                                 WHERE vault_id = ANY($1)
                                     AND account_id = ANY($2)
                                     AND updated_at > $3
                   AND deleted = false
                 ORDER BY updated_at ASC",
            )
            .bind(&accessible_vault_ids)
            .bind(&visible_account_ids)
            .bind(since)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, title, content, crdt_state, created_at, updated_at)| {
                    CloudAccountNote {
                        id,
                        account_id,
                        title,
                        content,
                        crdt_state: json_value_to_string(crdt_state),
                        created_at,
                        updated_at,
                    }
                },
            )
            .collect()
        };

        // Get account comments updated since timestamp
        let account_comments: Vec<CloudAccountComment> = if bootstrap {
            Vec::new()
        } else {
            sqlx::query_as::<
                _,
                (
                    String,
                    String,
                    Option<String>,
                    Option<String>,
                    String,
                    i64,
                    i64,
                ),
            >(
                "SELECT id, account_id, parent_id, author_email, content, created_at, updated_at
             FROM vault_account_comments
                         WHERE vault_id = ANY($1)
                             AND account_id = ANY($2)
                             AND updated_at > $3
               AND deleted = false
             ORDER BY updated_at ASC",
            )
            .bind(&accessible_vault_ids)
            .bind(&visible_account_ids)
            .bind(since)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, parent_id, author_email, content, created_at, updated_at)| {
                    CloudAccountComment {
                        id,
                        account_id,
                        parent_id,
                        author_email,
                        content,
                        created_at,
                        updated_at,
                    }
                },
            )
            .collect()
        };

        // Get account tasks updated since timestamp
        let account_tasks: Vec<CloudAccountTask> = sqlx::query_as::<
            _,
            (
                String,
                String,
                String,
                String,
                Option<String>,
                Option<String>,
                String,
                bool,
                Option<String>,
                Option<Value>,
                i64,
                i64,
            ),
        >(
            "SELECT id, vault_id, COALESCE(account_id, '') as account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at
             FROM vault_account_tasks
             WHERE vault_id = ANY($1)
               AND (account_id = ANY($2) OR account_id IS NULL OR account_id = '')
               AND updated_at > $3
               AND deleted = false
             ORDER BY updated_at ASC LIMIT $4",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_account_ids)
        .bind(since)
        .bind(if bootstrap { Some(100_i64) } else { None })
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(
                id,
                vault_id,
                account_id,
                title,
                details,
                due_date,
                status,
                completed,
                assignees,
                crdt_state,
                created_at,
                updated_at,
            )| {
                CloudAccountTask {
                    id,
                    vault_id,
                    account_id,
                    title,
                    details,
                    due_date,
                    status,
                    completed,
                    assignees: parse_assignees(assignees),
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

        // Get account stage transitions created since timestamp. These are
        // append-only audit rows authored by the server; they use
        // `transitioned_at` as both the canonical timestamp and the sync cursor.
        let account_stage_transitions: Vec<CloudAccountStageTransition> = if bootstrap {
            Vec::new()
        } else {
            sqlx::query_as::<_, (String, String, Option<String>, Option<String>, i64, String)>(
                "SELECT id, account_id, from_stage, to_stage, transitioned_at, vault_id
             FROM vault_account_stage_transitions
             WHERE vault_id = ANY($1)
               AND account_id = ANY($2)
               AND transitioned_at > $3
             ORDER BY transitioned_at ASC",
            )
            .bind(&accessible_vault_ids)
            .bind(&visible_account_ids)
            .bind(since)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, from_stage, to_stage, transitioned_at, vault_id)| {
                    CloudAccountStageTransition {
                        id,
                        account_id,
                        from_stage,
                        to_stage,
                        transitioned_at,
                        vault_id: Some(vault_id),
                    }
                },
            )
            .collect()
        };

        // Get sessions updated since timestamp
        let sessions: Vec<CloudSession> = sqlx::query(
                        "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
                         WHERE vault_id = ANY($1)
                             AND id = ANY($2)
                             AND updated_at > $3
               AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(&accessible_vault_ids)
                .bind(&visible_session_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
                .map(cloud_session_from_row)
        .collect();

        if bootstrap {
            return Ok(UserDataSync {
                accounts,
                sessions,
                account_tasks,
                // A preview omits history and must never advance a full cursor.
                server_version: 0,
                ..UserDataSync::default()
            });
        }

        // Get session notes updated since timestamp
        let session_notes: Vec<CloudSessionNote> = sqlx::query_as::<
            _,
            (
                String,
                Option<String>,
                Option<String>,
                String,
                Option<Value>,
                i64,
                i64,
            ),
        >(
            "SELECT id, session_id, title, content, crdt_state, created_at, updated_at
                 FROM vault_session_notes
                                 WHERE vault_id = ANY($1)
                                     AND session_id = ANY($2)
                                     AND updated_at > $3
                   AND deleted = false
                 ORDER BY updated_at ASC",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_session_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, title, content, crdt_state, created_at, updated_at)| {
                CloudSessionNote {
                    id,
                    session_id,
                    title,
                    content,
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

        // Get transcriptions (delta by updated_at)
        let transcriptions: Vec<CloudTranscription> =
            sqlx::query_as::<_, (String, String, String, String, i64)>(
                "SELECT id, session_id, speaker, content, timestamp
                 FROM vault_transcriptions
                                 WHERE vault_id = ANY($1)
                                     AND session_id = ANY($2)
                                     AND updated_at > $3
                   AND deleted = false
                 ORDER BY updated_at ASC",
            )
            .bind(&accessible_vault_ids)
            .bind(&visible_session_ids)
            .bind(since)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, session_id, speaker, content, timestamp)| CloudTranscription {
                    id,
                    session_id,
                    speaker,
                    content,
                    timestamp,
                },
            )
            .collect();

        // Get pinned resources (delta by updated_at)
        let pinned_resources: Vec<CloudPinnedResource> = sqlx::query_as::<
            _,
            (
                String,
                Option<String>,
                Option<String>,
                String,
                String,
                String,
                Option<String>,
                i64,
            ),
        >(
            "SELECT id, session_id, account_id, resource_type, title, content, url, timestamp
             FROM vault_pinned_resources
                         WHERE vault_id = ANY($1)
                             AND (
                                        (session_id IS NOT NULL AND session_id = ANY($2))
                                        OR (account_id IS NOT NULL AND account_id = ANY($3))
                             )
                             AND updated_at > $4
               AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_session_ids)
        .bind(&visible_account_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, account_id, resource_type, title, content, url, timestamp)| {
                CloudPinnedResource {
                    id,
                    session_id,
                    account_id,
                    resource_type,
                    title,
                    content,
                    url,
                    timestamp,
                }
            },
        )
        .collect();

        // Account-person links visible through visible accounts.
        let account_people: Vec<CloudAccountPerson> =
            sqlx::query_as::<_, (String, String, String, Option<String>, i64, i64, String)>(
                "SELECT id, account_id, person_id, override_role, created_at, updated_at, vault_id
             FROM vault_account_people
             WHERE vault_id = ANY($1)
               AND account_id = ANY($2)
               AND updated_at > $3
               AND deleted = false
             ORDER BY updated_at ASC",
            )
            .bind(&accessible_vault_ids)
            .bind(&visible_account_ids)
            .bind(since)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, person_id, override_role, created_at, updated_at, vault_id)| {
                    CloudAccountPerson {
                        id,
                        account_id,
                        person_id,
                        override_role,
                        created_at,
                        updated_at,
                        vault_id,
                    }
                },
            )
            .collect();

        // Session-person links visible through visible sessions.
        let session_people: Vec<CloudSessionPerson> = sqlx::query_as::<
            _,
            (
                String,
                String,
                String,
                Option<String>,
                bool,
                bool,
                Option<String>,
                i64,
                i64,
                String,
            ),
        >(
            "SELECT id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, vault_id
             FROM vault_session_people
             WHERE vault_id = ANY($1)
               AND session_id = ANY($2)
               AND updated_at > $3
               AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_session_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, vault_id)| {
                CloudSessionPerson {
                    id,
                    session_id,
                    person_id,
                    response_status,
                    is_self,
                    attendees_omitted,
                    source_event_id,
                    created_at,
                    updated_at,
                    vault_id,
                }
            },
        )
        .collect();

        let mut delta_person_ids: Vec<String> = account_people
            .iter()
            .map(|link| link.person_id.clone())
            .collect();
        delta_person_ids.extend(session_people.iter().map(|link| link.person_id.clone()));
        delta_person_ids.sort();
        delta_person_ids.dedup();

        // Person identities referenced by visible account/session links.
        let people: Vec<CloudPerson> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                Option<String>,
                bool,
                Option<String>,
                i64,
                i64,
                String,
                Option<String>,

            ),
        >(
            "SELECT DISTINCT p.id, p.canonical_email, p.name, p.title, p.is_internal, p.internal_user_email, p.created_at, p.updated_at, p.vault_id, p.person_identity::text
             FROM vault_people p
             WHERE p.vault_id = ANY($1)
               AND p.deleted = false
               AND (
                    p.updated_at > $2
                    OR p.id = ANY($5)
               )
               AND (
                    EXISTS (
                        SELECT 1
                        FROM vault_account_people ap
                        WHERE ap.vault_id = p.vault_id
                          AND ap.person_id = p.id
                          AND ap.deleted = false
                          AND ap.account_id = ANY($3)
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM vault_session_people sp
                        WHERE sp.vault_id = p.vault_id
                          AND sp.person_id = p.id
                          AND sp.deleted = false
                          AND sp.session_id = ANY($4)
                    )
               )
             ORDER BY p.updated_at ASC",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(&visible_account_ids)
        .bind(&visible_session_ids)
        .bind(&delta_person_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, vault_id, person_identity)| {
                CloudPerson {
                    person_identity,
                    id,
                    canonical_email,
                    name,
                    title,
                    is_internal,
                    internal_user_email,
                    created_at,
                    updated_at,
                    vault_id,
                }
            },
        )
        .collect();

        // Talk tracks visible to this user (owner or explicitly shared), delta by updated_at.
        let talk_tracks: Vec<CloudTalkTrack> = sqlx::query_as::<_, (String, String, String, String, Option<String>, i32, String, Option<Value>, i64, i64)>(
                        "SELECT t.id, t.owner_email, t.title, t.content, t.icon, t.sort_order, t.vault_id, t.crdt_state, t.created_at, t.updated_at
                         FROM vault_talk_tracks t
                         WHERE t.vault_id = ANY($1)
                             AND t.updated_at > $2
                             AND t.deleted = false
                             AND (
                                        LOWER(t.owner_email) = LOWER($3)
                                        OR EXISTS (
                                                SELECT 1
                                                FROM talk_track_shares tts
                                                WHERE tts.vault_id = t.vault_id
                                                    AND tts.talk_track_id = t.id
                                                    AND LOWER(tts.shared_with_email) = LOWER($3)
                                        )
                             )
                         ORDER BY t.updated_at ASC"
                )
                .bind(&accessible_vault_ids)
                .bind(since)
                .bind(email)
                .fetch_all(&self.pool)
                .await?
                .into_iter()
                .map(|(id, owner_email, title, content, icon, sort_order, vault_id, crdt_state, created_at, updated_at)| {
                        CloudTalkTrack {
                                id,
                                owner_email,
                                title,
                                content,
                                icon,
                                sort_order,
                                vault_id,
                                crdt_state: json_value_to_string(crdt_state),
                                created_at,
                                updated_at,
                        }
                })
                .collect();

        // Get deleted IDs
        let deleted_account_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT a.id
             FROM vault_accounts a
             WHERE a.vault_id = ANY($1)
               AND a.updated_at > $2
               AND a.deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_note_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT n.id
             FROM vault_account_notes n
             JOIN vault_accounts a
               ON a.id = n.account_id
              AND a.vault_id = n.vault_id
             WHERE n.vault_id = ANY($1)
               AND n.updated_at > $2
               AND n.deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_comment_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT c.id
             FROM vault_account_comments c
             JOIN vault_accounts a
               ON a.id = c.account_id
              AND a.vault_id = c.vault_id
             WHERE c.vault_id = ANY($1)
               AND c.updated_at > $2
               AND c.deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_task_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT t.id
                         FROM vault_account_tasks t
                         JOIN vault_accounts a
                             ON a.id = t.account_id
                            AND a.vault_id = t.vault_id
                         WHERE t.vault_id = ANY($1)
                             AND t.updated_at > $2
                             AND t.deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_session_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT s.id
             FROM vault_sessions s
             WHERE s.vault_id = ANY($1)
               AND s.updated_at > $2
               AND s.deleted = true
               AND (
                    LOWER(s.owner_email) = LOWER($3)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($3)
                    )
               )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        let deleted_session_note_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT n.id
             FROM vault_session_notes n
             JOIN vault_sessions s
               ON s.id = n.session_id
              AND s.vault_id = n.vault_id
             WHERE n.vault_id = ANY($1)
               AND n.updated_at > $2
               AND n.deleted = true
               AND (
                    LOWER(s.owner_email) = LOWER($3)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($3)
                    )
               )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        let deleted_transcription_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT t.id
             FROM vault_transcriptions t
             JOIN vault_sessions s
               ON s.id = t.session_id
              AND s.vault_id = t.vault_id
             WHERE t.vault_id = ANY($1)
               AND t.updated_at > $2
               AND t.deleted = true
               AND (
                    LOWER(s.owner_email) = LOWER($3)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($3)
                    )
               )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        let deleted_pinned_resource_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT pr.id
             FROM vault_pinned_resources pr
             LEFT JOIN vault_sessions s
               ON s.id = pr.session_id
              AND s.vault_id = pr.vault_id
             LEFT JOIN vault_accounts a
               ON a.id = pr.account_id
              AND a.vault_id = pr.vault_id
             WHERE pr.vault_id = ANY($1)
               AND pr.updated_at > $2
               AND pr.deleted = true
               AND (
                    (s.id IS NOT NULL AND (
                        LOWER(s.owner_email) = LOWER($3)
                        OR EXISTS (
                            SELECT 1
                            FROM session_shares ss
                            WHERE ss.vault_id = s.vault_id
                              AND ss.session_id = s.id
                              AND LOWER(ss.shared_with_email) = LOWER($3)
                        )
                    ))
                    OR (a.id IS NOT NULL AND a.id = ANY($4))
               )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(email)
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?;

        let deleted_talk_track_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT t.id
                         FROM vault_talk_tracks t
                         WHERE t.vault_id = ANY($1)
                             AND t.updated_at > $2
                             AND t.deleted = true
                             AND (
                                        LOWER(t.owner_email) = LOWER($3)
                                        OR EXISTS (
                                                SELECT 1
                                                FROM talk_track_shares tts
                                                WHERE tts.vault_id = t.vault_id
                                                    AND tts.talk_track_id = t.id
                                                    AND LOWER(tts.shared_with_email) = LOWER($3)
                                        )
                             )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        let deleted_account_person_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id
             FROM vault_account_people
             WHERE vault_id = ANY($1)
               AND account_id = ANY($2)
               AND updated_at > $3
               AND deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_account_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_session_person_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id
             FROM vault_session_people
             WHERE vault_id = ANY($1)
               AND session_id = ANY($2)
               AND updated_at > $3
               AND deleted = true",
        )
        .bind(&accessible_vault_ids)
        .bind(&visible_session_ids)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        let deleted_person_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT p.id
             FROM vault_people p
             WHERE p.vault_id = ANY($1)
               AND p.updated_at > $2
               AND p.deleted = true
               AND (
                    EXISTS (
                        SELECT 1
                        FROM vault_account_people ap
                        WHERE ap.vault_id = p.vault_id
                          AND ap.person_id = p.id
                          AND ap.account_id = ANY($3)
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM vault_session_people sp
                        WHERE sp.vault_id = p.vault_id
                          AND sp.person_id = p.id
                          AND sp.session_id = ANY($4)
                    )

                    OR EXISTS (
                        SELECT 1 FROM vault_people survivor
                        WHERE survivor.vault_id = p.vault_id AND survivor.deleted = false
                          AND survivor.person_identity->'merged_ids' @> jsonb_build_array(p.id)
                          AND (
                            EXISTS (SELECT 1 FROM vault_account_people ap
                                    WHERE ap.vault_id = survivor.vault_id AND ap.person_id = survivor.id
                                      AND ap.account_id = ANY($3) AND ap.deleted = false)
                            OR EXISTS (SELECT 1 FROM vault_session_people sp
                                       WHERE sp.vault_id = survivor.vault_id AND sp.person_id = survivor.id
                                         AND sp.session_id = ANY($4) AND sp.deleted = false)
                          )
                    )
               )",
        )
        .bind(&accessible_vault_ids)
        .bind(since)
        .bind(&visible_account_ids)
        .bind(&visible_session_ids)
        .fetch_all(&self.pool)
        .await?;

        // Get server version (max of all updated_at/timestamp fields)
        let server_version: i64 = sqlx::query_scalar(
            "SELECT COALESCE(GREATEST(
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_accounts WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_account_notes WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_account_comments WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_account_tasks WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_sessions WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_session_notes WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_transcriptions WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_pinned_resources WHERE (vault_id = ANY($1) OR (vault_id IS NULL AND owner_email = $2))),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_talk_tracks t WHERE t.vault_id = ANY($1)
                    AND (
                        LOWER(t.owner_email) = LOWER($2)
                        OR EXISTS (
                            SELECT 1 FROM talk_track_shares tts
                            WHERE tts.vault_id = t.vault_id
                              AND tts.talk_track_id = t.id
                              AND LOWER(tts.shared_with_email) = LOWER($2)
                        )
                    )
                ),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_people WHERE vault_id = ANY($1)),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_account_people WHERE vault_id = ANY($1)),
                (SELECT COALESCE(MAX(updated_at), 0) FROM vault_session_people WHERE vault_id = ANY($1))
             ), 0)"
        )
        .bind(&accessible_vault_ids)
        .bind(email)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(0);

        let account_merges = self
            .account_merges_since(&accessible_vault_ids, since)
            .await?;
        Ok(UserDataSync {
            account_merges,
            accounts,
            account_notes,
            account_comments,
            account_tasks,
            account_stage_transitions,
            sessions,
            session_notes,
            transcriptions,
            pinned_resources,
            talk_tracks,
            people,
            account_people,
            session_people,
            deleted_account_ids,
            deleted_note_ids,
            deleted_comment_ids,
            deleted_task_ids,
            deleted_session_ids,
            deleted_session_note_ids,
            deleted_transcription_ids,
            deleted_pinned_resource_ids,
            deleted_talk_track_ids,
            deleted_person_ids,
            deleted_account_person_ids,
            deleted_session_person_ids,
            server_version,
        })
    }

    async fn account_merges_since(
        &self,
        vaults: &[String],
        since: i64,
    ) -> Result<Vec<ida_sync::AccountMerge>> {
        Ok(sqlx::query("SELECT a.vault_id,a.id,a.slug,a.merged_into FROM vault_accounts a
            JOIN vault_accounts target ON target.vault_id=a.vault_id AND target.id=a.merged_into AND NOT target.deleted
            WHERE a.vault_id=ANY($1) AND a.merged_into IS NOT NULL AND a.updated_at > $2")
            .bind(vaults).bind(since).fetch_all(&self.pool).await?.into_iter()
            .map(|r| ida_sync::AccountMerge {vault_id:r.get(0),source_id:r.get(1),source_slug:r.get(2),target_id:r.get(3)}).collect())
    }

    /// Full sync for a single vault: returns all visible entities (accounts,
    /// sessions, notes, transcriptions, pinned resources, talk tracks) plus the
    /// current realtime head `server_seq` so the client can resume delta sync.
    pub async fn get_full_sync_for_vault(
        &self,
        vault_id: &str,
        email: &str,
        include_all_workspace_content: bool,
    ) -> Result<FullSyncResponse> {
        // Visible account IDs (readable workspace accounts)
        let visible_account_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT a.id
             FROM vault_accounts a
             WHERE a.vault_id = $1
               AND a.deleted = false",
        )
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        // Visible session IDs (owner or explicitly shared)
        let visible_session_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT s.id
             FROM vault_sessions s
             WHERE s.vault_id = $1
               AND s.deleted = false
               AND (
                    $3
                    OR LOWER(s.owner_email) = LOWER($2)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($2)
                    )
               )",
        )
        .bind(vault_id)
        .bind(email)
        .bind(include_all_workspace_content)
        .fetch_all(&self.pool)
        .await?;

        // Accounts
        let accounts: Vec<CloudAccount> = sqlx::query_as::<_, (String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, i64, i64)>(
            "SELECT id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at
             FROM vault_accounts
             WHERE id = ANY($1) AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|(id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at)| {
            CloudAccount { id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees: parse_assignees(assignees), vault_id, created_at, updated_at }
        })
        .collect();

        // Account notes
        let account_notes: Vec<CloudAccountNote> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                String,
                Option<Value>,
                i64,
                i64,
            ),
        >(
            "SELECT id, account_id, title, content, crdt_state, created_at, updated_at
             FROM vault_account_notes
             WHERE vault_id = $1 AND account_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, account_id, title, content, crdt_state, created_at, updated_at)| {
                CloudAccountNote {
                    id,
                    account_id,
                    title,
                    content,
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

        // Account comments
        let account_comments: Vec<CloudAccountComment> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                Option<String>,
                String,
                i64,
                i64,
            ),
        >(
            "SELECT id, account_id, parent_id, author_email, content, created_at, updated_at
             FROM vault_account_comments
             WHERE vault_id = $1 AND account_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, account_id, parent_id, author_email, content, created_at, updated_at)| {
                CloudAccountComment {
                    id,
                    account_id,
                    parent_id,
                    author_email,
                    content,
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

        // Account tasks
        let account_tasks: Vec<CloudAccountTask> = sqlx::query_as::<_, (String, String, String, String, Option<String>, Option<String>, String, bool, Option<String>, Option<Value>, i64, i64)>(
            "SELECT id, vault_id, COALESCE(account_id, '') as account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at
             FROM vault_account_tasks
             WHERE vault_id = $1 AND (account_id = ANY($2) OR account_id IS NULL OR account_id = '') AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(vault_id)
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|(id, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at)| {
            CloudAccountTask { id, vault_id, account_id, title, details, due_date, status, completed, assignees: parse_assignees(assignees), crdt_state: json_value_to_string(crdt_state), created_at, updated_at }
        })
        .collect();

        // Account stage transitions (append-only, server-authored)
        let account_stage_transitions: Vec<CloudAccountStageTransition> =
            sqlx::query_as::<_, (String, String, Option<String>, Option<String>, i64, String)>(
                "SELECT id, account_id, from_stage, to_stage, transitioned_at, vault_id
             FROM vault_account_stage_transitions
             WHERE vault_id = $1 AND account_id = ANY($2)
             ORDER BY transitioned_at ASC",
            )
            .bind(vault_id)
            .bind(&visible_account_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, from_stage, to_stage, transitioned_at, vault_id)| {
                    CloudAccountStageTransition {
                        id,
                        account_id,
                        from_stage,
                        to_stage,
                        transitioned_at,
                        vault_id: Some(vault_id),
                    }
                },
            )
            .collect();

        // Sessions
        let sessions: Vec<CloudSession> = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE id = ANY($1) AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(&visible_session_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(cloud_session_from_row)
        .collect();

        // Session notes
        let session_notes: Vec<CloudSessionNote> = sqlx::query_as::<
            _,
            (
                String,
                Option<String>,
                Option<String>,
                String,
                Option<Value>,
                i64,
                i64,
            ),
        >(
            "SELECT id, session_id, title, content, crdt_state, created_at, updated_at
             FROM vault_session_notes
             WHERE vault_id = $1 AND session_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_session_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, title, content, crdt_state, created_at, updated_at)| {
                CloudSessionNote {
                    id,
                    session_id,
                    title,
                    content,
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        )
        .collect();

        // Transcriptions
        let transcriptions: Vec<CloudTranscription> =
            sqlx::query_as::<_, (String, String, String, String, i64)>(
                "SELECT id, session_id, speaker, content, timestamp
             FROM vault_transcriptions
             WHERE vault_id = $1 AND session_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
            )
            .bind(vault_id)
            .bind(&visible_session_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, session_id, speaker, content, timestamp)| CloudTranscription {
                    id,
                    session_id,
                    speaker,
                    content,
                    timestamp,
                },
            )
            .collect();

        // Pinned resources
        let pinned_resources: Vec<CloudPinnedResource> = sqlx::query_as::<
            _,
            (
                String,
                Option<String>,
                Option<String>,
                String,
                String,
                String,
                Option<String>,
                i64,
            ),
        >(
            "SELECT id, session_id, account_id, resource_type, title, content, url, timestamp
             FROM vault_pinned_resources
             WHERE vault_id = $1
               AND (
                    (session_id IS NOT NULL AND session_id = ANY($2))
                    OR (account_id IS NOT NULL AND account_id = ANY($3))
               )
               AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_session_ids)
        .bind(&visible_account_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, account_id, resource_type, title, content, url, timestamp)| {
                CloudPinnedResource {
                    id,
                    session_id,
                    account_id,
                    resource_type,
                    title,
                    content,
                    url,
                    timestamp,
                }
            },
        )
        .collect();

        // Account-person links visible through visible accounts.
        let account_people: Vec<CloudAccountPerson> =
            sqlx::query_as::<_, (String, String, String, Option<String>, i64, i64, String)>(
                "SELECT id, account_id, person_id, override_role, created_at, updated_at, vault_id
             FROM vault_account_people
             WHERE vault_id = $1 AND account_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
            )
            .bind(vault_id)
            .bind(&visible_account_ids)
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(
                |(id, account_id, person_id, override_role, created_at, updated_at, vault_id)| {
                    CloudAccountPerson {
                        id,
                        account_id,
                        person_id,
                        override_role,
                        created_at,
                        updated_at,
                        vault_id,
                    }
                },
            )
            .collect();

        // Session-person links visible through visible sessions.
        let session_people: Vec<CloudSessionPerson> = sqlx::query_as::<
            _,
            (
                String,
                String,
                String,
                Option<String>,
                bool,
                bool,
                Option<String>,
                i64,
                i64,
                String,
            ),
        >(
            "SELECT id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, vault_id
             FROM vault_session_people
             WHERE vault_id = $1 AND session_id = ANY($2) AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_session_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, vault_id)| {
                CloudSessionPerson {
                    id,
                    session_id,
                    person_id,
                    response_status,
                    is_self,
                    attendees_omitted,
                    source_event_id,
                    created_at,
                    updated_at,
                    vault_id,
                }
            },
        )
        .collect();

        // Person identities referenced by visible account/session links.
        let people: Vec<CloudPerson> = sqlx::query_as::<
            _,
            (
                String,
                String,
                Option<String>,
                Option<String>,
                bool,
                Option<String>,
                i64,
                i64,
                String,
                Option<String>,

            ),
        >(
            "SELECT DISTINCT p.id, p.canonical_email, p.name, p.title, p.is_internal, p.internal_user_email, p.created_at, p.updated_at, p.vault_id, p.person_identity::text
             FROM vault_people p
             WHERE p.vault_id = $1
               AND p.deleted = false
               AND (
                    EXISTS (
                        SELECT 1
                        FROM vault_account_people ap
                        WHERE ap.vault_id = $1
                          AND ap.person_id = p.id
                          AND ap.deleted = false
                          AND ap.account_id = ANY($2)
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM vault_session_people sp
                        WHERE sp.vault_id = $1
                          AND sp.person_id = p.id
                          AND sp.deleted = false
                          AND sp.session_id = ANY($3)
                    )
               )
             ORDER BY p.updated_at ASC",
        )
        .bind(vault_id)
        .bind(&visible_account_ids)
        .bind(&visible_session_ids)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(
            |(id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, vault_id, person_identity)| {
                CloudPerson {
                    person_identity,
                    id,
                    canonical_email,
                    name,
                    title,
                    is_internal,
                    internal_user_email,
                    created_at,
                    updated_at,
                    vault_id,
                }
            },
        )
        .collect();

        // Talk tracks (owned by user or shared with user in this vault)
        let talk_tracks: Vec<CloudTalkTrack> = sqlx::query_as::<_, (String, String, String, String, Option<String>, i32, String, Option<Value>, i64, i64)>(
            "SELECT t.id, t.owner_email, t.title, t.content, t.icon, t.sort_order, t.vault_id, t.crdt_state, t.created_at, t.updated_at
             FROM vault_talk_tracks t
             WHERE t.vault_id = $1
               AND t.deleted = false
               AND (
                    $3
                    OR LOWER(t.owner_email) = LOWER($2)
                    OR EXISTS (
                        SELECT 1
                        FROM talk_track_shares tts
                        WHERE tts.vault_id = t.vault_id
                          AND tts.talk_track_id = t.id
                          AND LOWER(tts.shared_with_email) = LOWER($2)
                    )
               )
             ORDER BY t.sort_order ASC, t.updated_at ASC"
        )
        .bind(vault_id)
        .bind(email)
        .bind(include_all_workspace_content)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|(id, owner_email, title, content, icon, sort_order, vault_id, crdt_state, created_at, updated_at)| {
            CloudTalkTrack { id, owner_email, title, content, icon, sort_order, vault_id, crdt_state: json_value_to_string(crdt_state), created_at, updated_at }
        })
        .collect();

        // Get current head server_seq
        let server_seq = self.get_realtime_head_seq().await.unwrap_or(0);

        Ok(FullSyncResponse {
            account_merges: self.account_merges_since(&[vault_id.to_owned()], 0).await?,
            accounts,
            account_notes,
            account_comments,
            account_tasks,
            account_stage_transitions,
            sessions,
            session_notes,
            transcriptions,
            pinned_resources,
            people,
            account_people,
            session_people,
            talk_tracks,
            server_seq,
        })
    }

    /// Get all sessions for a vault. Kept for internal maintenance/tests; user-facing
    /// sync paths must use the visible-session helpers below.
    #[allow(dead_code)]
    pub async fn get_vault_sessions_since(
        &self,
        vault_id: &str,
        since: i64,
    ) -> Result<Vec<CloudSession>> {
        let sessions: Vec<CloudSession> = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE vault_id = $1 AND updated_at > $2 AND deleted = false
             ORDER BY updated_at ASC"
        )
        .bind(vault_id)
        .bind(since)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(cloud_session_from_row)
        .collect();

        Ok(sessions)
    }

    /// Count sessions (deleted or not) for a vault since a timestamp
    #[allow(dead_code)]
    pub async fn count_vault_sessions_since(
        &self,
        vault_id: &str,
        since: i64,
        deleted: bool,
    ) -> Result<i64> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM vault_sessions WHERE vault_id = $1 AND updated_at > $2 AND deleted = $3",
        )
        .bind(vault_id)
        .bind(since)
        .bind(deleted)
        .fetch_one(&self.pool)
        .await?;

        Ok(count)
    }

    /// Get max updated_at for a vault since a timestamp (includes deleted=true)
    #[allow(dead_code)]
    pub async fn get_vault_sessions_server_version(
        &self,
        vault_id: &str,
        since: i64,
    ) -> Result<i64> {
        let version: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(updated_at), $2) FROM vault_sessions WHERE vault_id = $1 AND updated_at > $2",
        )
        .bind(vault_id)
        .bind(since)
        .fetch_one(&self.pool)
        .await?;

        Ok(version)
    }

    /// Get sessions for a vault (paged) since a timestamp
    #[allow(dead_code)]
    pub async fn get_vault_sessions_since_page(
        &self,
        vault_id: &str,
        since: i64,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<CloudSession>> {
        let sessions: Vec<CloudSession> = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE vault_id = $1 AND updated_at > $2 AND deleted = false
             ORDER BY updated_at ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(since)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(cloud_session_from_row)
        .collect();

        Ok(sessions)
    }

    /// Get deleted session IDs for a vault since a timestamp
    #[allow(dead_code)]
    pub async fn get_deleted_vault_sessions_since(
        &self,
        vault_id: &str,
        since: i64,
    ) -> Result<Vec<String>> {
        let deleted_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM vault_sessions
             WHERE vault_id = $1 AND updated_at > $2 AND deleted = true",
        )
        .bind(vault_id)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;

        Ok(deleted_ids)
    }

    /// Get deleted session IDs for a vault (paged) since a timestamp
    #[allow(dead_code)]
    pub async fn get_deleted_vault_sessions_since_page(
        &self,
        vault_id: &str,
        since: i64,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<String>> {
        let deleted_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM vault_sessions
             WHERE vault_id = $1 AND updated_at > $2 AND deleted = true
             ORDER BY updated_at ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(since)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        Ok(deleted_ids)
    }

    /// Count sessions visible to a user (deleted or not) for a vault since a timestamp.
    pub async fn count_visible_vault_sessions_since(
        &self,
        vault_id: &str,
        email: &str,
        since: i64,
        deleted: bool,
    ) -> Result<i64> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)
             FROM vault_sessions s
             WHERE s.vault_id = $1
               AND s.updated_at > $2
               AND s.deleted = $3
               AND (
                    LOWER(s.owner_email) = LOWER($4)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($4)
                    )
               )",
        )
        .bind(vault_id)
        .bind(since)
        .bind(deleted)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(count)
    }

    /// Get visible sessions for a vault (paged) since a timestamp.
    pub async fn get_visible_vault_sessions_since_page(
        &self,
        vault_id: &str,
        email: &str,
        since: i64,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<CloudSession>> {
        let sessions: Vec<CloudSession> = sqlx::query(
            "SELECT s.id, s.account_id, s.vault_id, s.owner_email, s.title, s.slug, s.created_at, s.ended_at, s.total_duration, s.metadata, s.calendar_event_id, s.calendar_event_status, s.calendar_event_summary, s.calendar_event_start, s.calendar_event_end, s.meeting_class, s.updated_at
             FROM vault_sessions s
             WHERE s.vault_id = $1
               AND s.updated_at > $2
               AND s.deleted = false
               AND (
                    LOWER(s.owner_email) = LOWER($5)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($5)
                    )
               )
             ORDER BY s.updated_at ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(since)
        .bind(limit)
        .bind(offset)
        .bind(email)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(cloud_session_from_row)
        .collect();

        Ok(sessions)
    }

    /// Get visible deleted session IDs for a vault (paged) since a timestamp.
    pub async fn get_visible_deleted_vault_sessions_since_page(
        &self,
        vault_id: &str,
        email: &str,
        since: i64,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<String>> {
        let deleted_ids: Vec<String> = sqlx::query_scalar(
            "SELECT s.id
             FROM vault_sessions s
             WHERE s.vault_id = $1
               AND s.updated_at > $2
               AND s.deleted = true
               AND (
                    LOWER(s.owner_email) = LOWER($5)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($5)
                    )
               )
             ORDER BY s.updated_at ASC
             LIMIT $3 OFFSET $4",
        )
        .bind(vault_id)
        .bind(since)
        .bind(limit)
        .bind(offset)
        .bind(email)
        .fetch_all(&self.pool)
        .await?;

        Ok(deleted_ids)
    }

    /// Get max updated_at for visible vault sessions since a timestamp (includes deleted=true).
    pub async fn get_visible_vault_sessions_server_version(
        &self,
        vault_id: &str,
        email: &str,
        since: i64,
    ) -> Result<i64> {
        let version: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(s.updated_at), $2)
             FROM vault_sessions s
             WHERE s.vault_id = $1
               AND s.updated_at > $2
               AND (
                    LOWER(s.owner_email) = LOWER($3)
                    OR EXISTS (
                        SELECT 1
                        FROM session_shares ss
                        WHERE ss.vault_id = s.vault_id
                          AND ss.session_id = s.id
                          AND LOWER(ss.shared_with_email) = LOWER($3)
                    )
               )",
        )
        .bind(vault_id)
        .bind(since)
        .bind(email)
        .fetch_one(&self.pool)
        .await?;

        Ok(version)
    }

    pub async fn upsert_user_data(
        &self,
        email: &str,
        request: &PushUserDataRequest,
        writable_vault_ids: &[String],
    ) -> Result<(i64, Vec<CloudAccountStageTransition>)> {
        let now = chrono::Utc::now().timestamp();
        let can_write_vault = |vault_id: &str| writable_vault_ids.iter().any(|v| v == vault_id);

        // Begin transaction
        let mut tx = self.pool.begin().await?;

        // Track stage transitions to return (for realtime broadcast). These are
        // server-authored: any account upsert that changes stage generates a
        // row in vault_account_stage_transitions.
        let mut new_stage_transitions: Vec<CloudAccountStageTransition> = Vec::new();

        // Upsert accounts
        for account in &request.accounts {
            let assignees_json =
                serde_json::to_string(&account.assignees).unwrap_or_else(|_| "[]".to_string());

            let account_vault_id = account
                .vault_id
                .as_deref()
                .filter(|vault_id| can_write_vault(vault_id));

            if let Some(vault_id) = account_vault_id {
                // Use cloud-provided slug, or derive from name if missing
                let effective_slug = account
                    .slug
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| slugify(&account.name));

                // Capture prior stage *before* the upsert so we can detect
                // a server-authored stage transition.
                let prior_stage: Option<Option<String>> = sqlx::query_scalar(
                    "SELECT stage FROM vault_accounts \
                     WHERE id = $1 AND vault_id = $2 AND deleted = false",
                )
                .bind(&account.id)
                .bind(vault_id)
                .fetch_optional(&mut *tx)
                .await?;
                let prior_stage: Option<String> = prior_stage.flatten();

                sqlx::query(
                    "INSERT INTO vault_accounts (id, owner_email, vault_id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, created_at, updated_at, deleted)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, false)
                     ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                        name = EXCLUDED.name,
                        slug = EXCLUDED.slug,
                        domain = EXCLUDED.domain,
                        industry = EXCLUDED.industry,
                        stage = EXCLUDED.stage,
                        disqualified_reason = EXCLUDED.disqualified_reason,
                        estimated_deal_size = EXCLUDED.estimated_deal_size,
                        priority = EXCLUDED.priority,
                        people_overrides = EXCLUDED.people_overrides,
                        custom_properties = COALESCE(EXCLUDED.custom_properties, vault_accounts.custom_properties),
                        assignees = EXCLUDED.assignees,
                        updated_at = EXCLUDED.updated_at,
                        deleted = false
                     WHERE COALESCE(vault_accounts.updated_at, 0) < EXCLUDED.updated_at"
                )
                .bind(&account.id)
                .bind(email)
                .bind(vault_id)
                .bind(&account.name)
                .bind(&effective_slug)
                .bind(&account.domain)
                .bind(&account.industry)
                .bind(&account.stage)
                .bind(&account.disqualified_reason)
                .bind(account.estimated_deal_size)
                .bind(&account.priority)
                .bind(&account.people_overrides)
                .bind(&account.custom_properties)
                .bind(&assignees_json)
                .bind(account.created_at)
                .bind(account.updated_at)
                .execute(&mut *tx)
                .await?;

                // Read the post-upsert stage and, if it changed (including the
                // insert case where prior_stage is None), record a transition.
                let post_stage: Option<Option<String>> = sqlx::query_scalar(
                    "SELECT stage FROM vault_accounts \
                     WHERE id = $1 AND vault_id = $2 AND deleted = false",
                )
                .bind(&account.id)
                .bind(vault_id)
                .fetch_optional(&mut *tx)
                .await?;
                let post_stage: Option<String> = post_stage.flatten();

                // Only emit a transition when the upsert actually changed the
                // stage. The initial insert of an account with no stage does
                // not produce a transition (prior None → post None).
                if prior_stage != post_stage {
                    let transition_id = uuid::Uuid::new_v4().to_string();
                    let transitioned_at = account.updated_at;
                    sqlx::query(
                        "INSERT INTO vault_account_stage_transitions \
                         (id, owner_email, vault_id, account_id, from_stage, to_stage, transitioned_at) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7) \
                         ON CONFLICT (id, owner_email) DO NOTHING",
                    )
                    .bind(&transition_id)
                    .bind(email)
                    .bind(vault_id)
                    .bind(&account.id)
                    .bind(&prior_stage)
                    .bind(&post_stage)
                    .bind(transitioned_at)
                    .execute(&mut *tx)
                    .await?;
                    new_stage_transitions.push(CloudAccountStageTransition {
                        id: transition_id,
                        account_id: account.id.clone(),
                        from_stage: prior_stage,
                        to_stage: post_stage,
                        transitioned_at,
                        vault_id: Some(vault_id.to_string()),
                    });
                }
            } else {
                // Invariant: accounts must be vault-scoped and user must have write access.
                tracing::warn!(
                    email = %email,
                    account_id = %account.id,
                    vault_id = ?account.vault_id,
                    "Skipping account upsert without writable vault_id"
                );
                continue;
            }
        }

        // Upsert account notes
        for note in &request.account_notes {
            let actor = request.device_id.as_deref().unwrap_or("http_push");
            let note_vault_id: Option<String> = sqlx::query_scalar::<_, Option<String>>(
                "SELECT vault_id FROM vault_accounts WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) ORDER BY updated_at DESC LIMIT 1",
            )
            .bind(&note.account_id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();

            let note_vault_id = note_vault_id.filter(|vault_id| can_write_vault(vault_id));
            let Some(note_vault_id) = note_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            else {
                tracing::warn!(
                    email = %email,
                    note_id = %note.id,
                    account_id = %note.account_id,
                    "Skipping account note upsert missing writable vault_id"
                );
                continue;
            };

            let existing: Option<(String, Option<String>, String, Option<Value>, i64, i64)> =
                sqlx::query_as(
                    "SELECT account_id, title, content, crdt_state, updated_at, created_at
                     FROM vault_account_notes
                     WHERE id = $1 AND owner_email = $2
                     ORDER BY updated_at DESC
                     LIMIT 1",
                )
                .bind(&note.id)
                .bind(email)
                .fetch_optional(&mut *tx)
                .await?;

            let (
                final_account_id,
                final_title,
                final_content,
                final_crdt_state,
                final_updated_at,
                final_created_at,
            ) = if let Some((
                local_account_id,
                local_title,
                local_content,
                local_crdt_state,
                local_updated_at,
                local_created_at,
            )) = existing
            {
                let local_state_json = local_crdt_state.map(|value| value.to_string());

                let mut local_values = BTreeMap::new();
                local_values.insert("account_id".to_string(), Value::String(local_account_id));
                local_values.insert(
                    "title".to_string(),
                    local_title.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("content".to_string(), Value::String(local_content));

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert(
                    "account_id".to_string(),
                    Value::String(note.account_id.clone()),
                );
                incoming_values.insert(
                    "title".to_string(),
                    note.title.clone().map(Value::String).unwrap_or(Value::Null),
                );
                incoming_values.insert("content".to_string(), Value::String(note.content.clone()));

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_state_json.as_deref(),
                    note.crdt_state.as_deref(),
                    local_updated_at,
                    note.updated_at,
                    "server",
                    actor,
                );

                (
                    value_to_string(merged.values.get("account_id"), &note.account_id),
                    value_to_opt_string(merged.values.get("title")),
                    value_to_string(merged.values.get("content"), &note.content),
                    merged.state_json,
                    normalize_unix_seconds(
                        merged.updated_at.max(note.updated_at).max(local_updated_at),
                    ),
                    local_created_at.min(note.created_at),
                )
            } else {
                (
                    note.account_id.clone(),
                    note.title.clone(),
                    note.content.clone(),
                    note.crdt_state.clone().or_else(|| {
                        note_crdt::bump_fields(
                            None,
                            &["account_id", "title", "content"],
                            actor,
                            note.updated_at,
                        )
                    }),
                    note.updated_at,
                    note.created_at,
                )
            };

            sqlx::query(
                "INSERT INTO vault_account_notes (id, owner_email, vault_id, account_id, title, content, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, false)
                 ON CONFLICT (id, owner_email) DO UPDATE SET
                    vault_id = EXCLUDED.vault_id,
                    account_id = EXCLUDED.account_id,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false"
            )
            .bind(&note.id)
            .bind(email)
            .bind(note_vault_id)
            .bind(&final_account_id)
            .bind(&final_title)
            .bind(&final_content)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&mut *tx)
            .await?;
        }

        // Upsert account comments
        for comment in &request.account_comments {
            let comment_vault_id: Option<String> = sqlx::query_scalar::<_, Option<String>>(
                "SELECT vault_id FROM vault_accounts WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) ORDER BY updated_at DESC LIMIT 1",
            )
            .bind(&comment.account_id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();

            let comment_vault_id = comment_vault_id.filter(|vault_id| can_write_vault(vault_id));
            let Some(vault_id) = comment_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            else {
                tracing::warn!(
                    email = %email,
                    comment_id = %comment.id,
                    account_id = %comment.account_id,
                    "Skipping account comment upsert missing writable vault_id"
                );
                continue;
            };

            let comment_exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM vault_account_comments
                    WHERE id = $1 AND vault_id = $2 AND deleted = false
                 )",
            )
            .bind(&comment.id)
            .bind(vault_id)
            .fetch_one(&mut *tx)
            .await?;

            sqlx::query(
                "INSERT INTO vault_account_comments (id, owner_email, vault_id, account_id, parent_id, author_email, content, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
                 ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                    vault_id = EXCLUDED.vault_id,
                    account_id = EXCLUDED.account_id,
                    parent_id = EXCLUDED.parent_id,
                    author_email = EXCLUDED.author_email,
                    content = EXCLUDED.content,
                    created_at = LEAST(vault_account_comments.created_at, EXCLUDED.created_at),
                    updated_at = EXCLUDED.updated_at,
                    deleted = false
                 WHERE vault_account_comments.updated_at < EXCLUDED.updated_at",
            )
            .bind(&comment.id)
            .bind(email)
            .bind(vault_id)
            .bind(&comment.account_id)
            .bind(&comment.parent_id)
            .bind(&comment.author_email)
            .bind(&comment.content)
            .bind(comment.created_at)
            .bind(comment.updated_at)
            .execute(&mut *tx)
            .await?;

            if !comment_exists {
                Self::enqueue_account_comment_notifications(
                    &mut tx,
                    email,
                    vault_id,
                    &comment.account_id,
                    &comment.id,
                    &comment.content,
                    now,
                )
                .await?;
            }
        }

        // Upsert account tasks
        for task in &request.account_tasks {
            let actor = request.device_id.as_deref().unwrap_or("http_push");
            let assignees_json =
                serde_json::to_string(&task.assignees).unwrap_or_else(|_| "[]".to_string());

            // Task scope is explicit. Linked legacy clients may derive it from
            // the parent account, but accountless tasks must name a workspace;
            // choosing an arbitrary membership can silently cross tenants.
            let requested_vault_id = task.vault_id.trim();
            let task_vault_id: Option<String> = if !requested_vault_id.is_empty() {
                Some(requested_vault_id.to_string())
            } else if !task.account_id.is_empty() {
                sqlx::query_scalar::<_, Option<String>>(
                    "SELECT vault_id FROM vault_accounts WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) ORDER BY updated_at DESC LIMIT 1",
                )
                .bind(&task.account_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten()
            } else {
                None
            };

            let task_vault_id = task_vault_id.filter(|vault_id| can_write_vault(vault_id));
            let Some(vault_id) = task_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            else {
                tracing::warn!(
                    email = %email,
                    task_id = %task.id,
                    account_id = %task.account_id,
                    "Skipping account task upsert missing writable vault_id"
                );
                continue;
            };

            if !task.account_id.is_empty() {
                let account_in_task_vault = sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(
                       SELECT 1 FROM vault_accounts
                       WHERE id = $1 AND vault_id = $2 AND ida_is_live_account_ref(vault_accounts)
                     )",
                )
                .bind(&task.account_id)
                .bind(vault_id)
                .fetch_one(&mut *tx)
                .await?;
                if !account_in_task_vault {
                    tracing::warn!(
                        email = %email,
                        task_id = %task.id,
                        account_id = %task.account_id,
                        vault_id = %vault_id,
                        "Skipping cross-workspace account task upsert"
                    );
                    continue;
                }
            }

            let id_exists_in_other_vault: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                   SELECT 1 FROM vault_account_tasks
                   WHERE id = $1 AND vault_id <> $2
                 )",
            )
            .bind(&task.id)
            .bind(vault_id)
            .fetch_one(&mut *tx)
            .await?;
            if id_exists_in_other_vault {
                tracing::warn!(
                    email = %email,
                    task_id = %task.id,
                    vault_id = %vault_id,
                    "Skipping task id already owned by another workspace"
                );
                continue;
            }

            // Snapshot canonical assignees before merging. This is deliberately
            // vault-scoped (rather than owner-scoped) because collaborators can
            // update the same shared task.
            let prior_assignees_json: Option<Option<String>> = sqlx::query_scalar(
                "SELECT assignees FROM vault_account_tasks
                 WHERE id = $1 AND vault_id = $2 AND deleted = false
                 LIMIT 1",
            )
            .bind(&task.id)
            .bind(vault_id)
            .fetch_optional(&mut *tx)
            .await?;
            let prior_assignees = parse_assignees(prior_assignees_json.flatten());

            let existing: Option<(
                String,
                String,
                Option<String>,
                Option<String>,
                String,
                bool,
                Option<String>,
                Option<Value>,
                i64,
                i64,
            )> = sqlx::query_as(
                "SELECT account_id, title, details, due_date, status, completed, assignees, crdt_state, updated_at, created_at
                 FROM vault_account_tasks
                 WHERE id = $1 AND owner_email = $2 AND vault_id = $3
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(&task.id)
            .bind(email)
            .bind(vault_id)
            .fetch_optional(&mut *tx)
            .await?;

            let (
                final_account_id,
                final_title,
                final_details,
                final_due_date,
                final_status,
                final_completed,
                final_assignees_json,
                final_crdt_state,
                final_updated_at,
                final_created_at,
            ) = if let Some((
                local_account_id,
                local_title,
                local_details,
                local_due_date,
                local_status,
                local_completed,
                local_assignees,
                local_crdt_state,
                local_updated_at,
                local_created_at,
            )) = existing
            {
                let local_state_json = local_crdt_state.map(|value| value.to_string());
                let local_assignees_vec = parse_assignees(local_assignees);

                let mut local_values = BTreeMap::new();
                local_values.insert("account_id".to_string(), Value::String(local_account_id));
                local_values.insert("title".to_string(), Value::String(local_title));
                local_values.insert(
                    "details".to_string(),
                    local_details.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "due_date".to_string(),
                    local_due_date.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("status".to_string(), Value::String(local_status));
                local_values.insert("completed".to_string(), Value::Bool(local_completed));
                local_values.insert(
                    "assignees".to_string(),
                    serde_json::to_value(local_assignees_vec).unwrap_or(Value::Array(vec![])),
                );

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert(
                    "account_id".to_string(),
                    Value::String(task.account_id.clone()),
                );
                incoming_values.insert("title".to_string(), Value::String(task.title.clone()));
                incoming_values.insert(
                    "details".to_string(),
                    task.details
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "due_date".to_string(),
                    task.due_date
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert("status".to_string(), Value::String(task.status.clone()));
                incoming_values.insert("completed".to_string(), Value::Bool(task.completed));
                incoming_values.insert(
                    "assignees".to_string(),
                    serde_json::to_value(&task.assignees).unwrap_or(Value::Array(vec![])),
                );

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_state_json.as_deref(),
                    task.crdt_state.as_deref(),
                    local_updated_at,
                    task.updated_at,
                    "server",
                    actor,
                );

                let merged_assignees_json = serde_json::to_string(
                    &merged
                        .values
                        .get("assignees")
                        .cloned()
                        .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
                        .unwrap_or_else(|| task.assignees.clone()),
                )
                .unwrap_or_else(|_| assignees_json.clone());

                (
                    value_to_string(merged.values.get("account_id"), &task.account_id),
                    value_to_string(merged.values.get("title"), &task.title),
                    value_to_opt_string(merged.values.get("details")),
                    value_to_opt_string(merged.values.get("due_date")),
                    value_to_string(merged.values.get("status"), &task.status),
                    value_to_bool(merged.values.get("completed"), task.completed),
                    merged_assignees_json,
                    merged.state_json,
                    normalize_unix_seconds(
                        merged.updated_at.max(task.updated_at).max(local_updated_at),
                    ),
                    local_created_at.min(task.created_at),
                )
            } else {
                (
                    task.account_id.clone(),
                    task.title.clone(),
                    task.details.clone(),
                    task.due_date.clone(),
                    task.status.clone(),
                    task.completed,
                    assignees_json,
                    task.crdt_state.clone().or_else(|| {
                        note_crdt::bump_fields(
                            None,
                            &[
                                "account_id",
                                "title",
                                "details",
                                "due_date",
                                "status",
                                "completed",
                                "assignees",
                            ],
                            actor,
                            task.updated_at,
                        )
                    }),
                    task.updated_at,
                    task.created_at,
                )
            };

            sqlx::query(
                     "INSERT INTO vault_account_tasks (id, owner_email, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at, deleted)
                      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, false)
                 ON CONFLICT (id, owner_email) DO UPDATE SET
                    vault_id = EXCLUDED.vault_id,
                    account_id = EXCLUDED.account_id,
                    title = EXCLUDED.title,
                    details = EXCLUDED.details,
                    due_date = EXCLUDED.due_date,
                    status = EXCLUDED.status,
                    completed = EXCLUDED.completed,
                    assignees = EXCLUDED.assignees,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false",
            )
            .bind(&task.id)
            .bind(email)
            .bind(vault_id)
            .bind(&final_account_id)
            .bind(&final_title)
            .bind(&final_details)
            .bind(&final_due_date)
            .bind(&final_status)
            .bind(final_completed)
            .bind(&final_assignees_json)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&mut *tx)
            .await?;

            let final_assignees = parse_assignees(Some(final_assignees_json.clone()));
            let newly_assigned =
                newly_assigned_recipients(&prior_assignees, &final_assignees, email);

            if !newly_assigned.is_empty() {
                let actor_name: String = sqlx::query_scalar(
                    "SELECT COALESCE(NULLIF(name, ''), email) FROM users
                     WHERE LOWER(email) = LOWER($1)",
                )
                .bind(email)
                .fetch_optional(&mut *tx)
                .await?
                .or_else(|| infer_display_name_from_email(email))
                .unwrap_or_else(|| email.to_string());
                let (vault_name, vault_slug): (String, Option<String>) = sqlx::query_as(
                    "SELECT name, slug FROM vaults WHERE vault_id = $1 AND deleted_at IS NULL",
                )
                .bind(vault_id)
                .fetch_one(&mut *tx)
                .await?;
                let account: Option<(String, Option<String>)> =
                    if final_account_id.trim().is_empty() {
                        None
                    } else {
                        sqlx::query_as(
                            "SELECT name, domain FROM vault_accounts
                         WHERE id = $1 AND vault_id = $2 AND deleted = false
                         LIMIT 1",
                        )
                        .bind(&final_account_id)
                        .bind(vault_id)
                        .fetch_optional(&mut *tx)
                        .await?
                    };

                for recipient_email in newly_assigned {
                    // Assignee fields are client-provided. Restrict outbound mail
                    // to actual members to prevent this path becoming an email relay.
                    let is_member: bool = sqlx::query_scalar(
                        "SELECT EXISTS(
                            SELECT 1 FROM vault_members
                            WHERE vault_id = $1 AND LOWER(email) = LOWER($2)
                         )",
                    )
                    .bind(vault_id)
                    .bind(&recipient_email)
                    .fetch_one(&mut *tx)
                    .await?;
                    if !is_member {
                        continue;
                    }

                    let event_key = format!(
                        "task_assigned:{}:{}:{}",
                        task.id, recipient_email, final_updated_at
                    );
                    let payload = serde_json::to_value(TaskAssignmentEmailPayload {
                        actor_name: actor_name.clone(),
                        task_id: task.id.clone(),
                        task_title: final_title.clone(),
                        due_date: final_due_date.clone(),
                        account_name: account.as_ref().map(|(name, _)| name.clone()),
                        account_domain: account.as_ref().and_then(|(_, domain)| domain.clone()),
                        vault_name: vault_name.clone(),
                        vault_slug: vault_slug
                            .clone()
                            .filter(|value| !value.trim().is_empty())
                            .unwrap_or_else(|| "workspace".to_string()),
                    })?;
                    sqlx::query(
                        "INSERT INTO email_notification_deliveries
                         (event_key, notification_type, recipient_email, payload, status,
                          attempts, next_attempt_at, created_at, updated_at)
                         VALUES ($1, 'task_assigned', $2, $3, 'pending', 0, $4, $4, $4)
                         ON CONFLICT (event_key) DO NOTHING",
                    )
                    .bind(event_key)
                    .bind(recipient_email)
                    .bind(payload)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }

        // Upsert sessions
        // If a session is linked to a calendar event, enforce a 1:1 mapping by remapping
        // any incoming session IDs to the canonical session for that (owner_email, calendar_event_id).
        let mut session_id_remap: HashMap<String, String> = HashMap::new();
        for session in &request.sessions {
            let normalized_calendar_event_id = session
                .calendar_event_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let normalized_calendar_event_summary = session
                .calendar_event_summary
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let normalized_calendar_event_start = session
                .calendar_event_start
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let normalized_calendar_event_end = session
                .calendar_event_end
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let normalized_meeting_class = session
                .meeting_class
                .as_deref()
                .map(str::trim)
                .filter(|value| matches!(*value, "internal" | "partner" | "external"));

            let requested_session_vault_id = session
                .vault_id
                .as_ref()
                .filter(|vault_id| can_write_vault(vault_id));
            let effective_session_id: String = if let (Some(event_id), Some(event_vault_id)) =
                (normalized_calendar_event_id, requested_session_vault_id)
            {
                let existing_id: Option<String> = sqlx::query_scalar(
                    "SELECT id FROM vault_sessions
                     WHERE owner_email = $1 AND calendar_event_id = $2 AND vault_id = $3
                     ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
                     LIMIT 1",
                )
                .bind(email)
                .bind(event_id)
                .bind(event_vault_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten();

                if let Some(existing_id) = existing_id {
                    if existing_id != session.id {
                        session_id_remap.insert(session.id.clone(), existing_id.clone());
                    }
                    existing_id
                } else {
                    session.id.clone()
                }
            } else {
                session.id.clone()
            };

            let mut session_vault_id = session
                .vault_id
                .as_ref()
                .filter(|vault_id| can_write_vault(vault_id))
                .cloned();
            if session_vault_id.is_none() {
                session_vault_id = sqlx::query_scalar::<_, Option<String>>(
                    "SELECT vault_id FROM vault_sessions WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
                )
                .bind(&effective_session_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten();
                session_vault_id = session_vault_id.filter(|vault_id| can_write_vault(vault_id));
            }

            if let Some(vault_id) = session_vault_id.as_deref() {
                let scoped_account_id = if let Some(account_id) = session
                    .account_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    let account_in_session_vault: bool = sqlx::query_scalar(
                        "SELECT EXISTS(
                           SELECT 1 FROM vault_accounts
                           WHERE id = $1 AND vault_id = $2 AND ida_is_live_account_ref(vault_accounts)
                         )",
                    )
                    .bind(account_id)
                    .bind(vault_id)
                    .fetch_one(&mut *tx)
                    .await?;
                    if account_in_session_vault {
                        Some(account_id.to_string())
                    } else {
                        tracing::warn!(
                            email = %email,
                            session_id = %session.id,
                            account_id = %account_id,
                            vault_id = %vault_id,
                            "Dropping cross-workspace account reference from session"
                        );
                        None
                    }
                } else {
                    None
                };
                let session_slug: Option<String> = if let Some(title) = session.title.as_deref() {
                    // Slug reservations made earlier in this batch are only visible
                    // through the transaction's connection, not through the pool.
                    Some(
                        Self::generate_unique_session_slug_on_connection(
                            &mut tx,
                            title,
                            vault_id,
                            email,
                            Some(&effective_session_id),
                        )
                        .await?,
                    )
                } else {
                    None
                };
                sqlx::query(
                    "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at, deleted)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, false)
                            ON CONFLICT (id, owner_email) DO UPDATE SET
                        vault_id = EXCLUDED.vault_id,
                        account_id = EXCLUDED.account_id,
                        title = EXCLUDED.title,
                        slug = EXCLUDED.slug,
                        ended_at = EXCLUDED.ended_at,
                        total_duration = EXCLUDED.total_duration,
                        metadata = EXCLUDED.metadata,
                        calendar_event_id = EXCLUDED.calendar_event_id,
                        calendar_event_status = EXCLUDED.calendar_event_status,
                        calendar_event_summary = EXCLUDED.calendar_event_summary,
                        calendar_event_start = EXCLUDED.calendar_event_start,
                        calendar_event_end = EXCLUDED.calendar_event_end,
                        meeting_class = EXCLUDED.meeting_class,
                        updated_at = EXCLUDED.updated_at,
                        deleted = false
                     WHERE vault_sessions.updated_at < EXCLUDED.updated_at"
                )
                .bind(&effective_session_id)
                .bind(email)
                .bind(&scoped_account_id)
                .bind(vault_id)
                .bind(&session.title)
                .bind(&session_slug)
                .bind(session.created_at)
                .bind(session.ended_at)
                .bind(session.total_duration)
                .bind(&session.metadata)
                .bind(normalized_calendar_event_id)
                .bind(session.calendar_event_status.as_deref())
                .bind(normalized_calendar_event_summary)
                .bind(normalized_calendar_event_start)
                .bind(normalized_calendar_event_end)
                .bind(normalized_meeting_class)
                .bind(session.updated_at)
                .execute(&mut *tx)
                .await?;
            } else {
                tracing::warn!(
                    email = %email,
                    session_id = %session.id,
                    mapped_session_id = %effective_session_id,
                    vault_id = ?session.vault_id,
                    "Skipping session upsert missing writable vault_id"
                );
                continue;
            }
        }

        // Upsert session notes
        for note in &request.session_notes {
            let incoming_session_id = note
                .session_id
                .as_ref()
                .and_then(|session_id| session_id_remap.get(session_id).cloned())
                .or_else(|| note.session_id.clone());

            let actor = request.device_id.as_deref().unwrap_or("http_push");
            let note_vault_id: Option<String> = if let Some(session_id) =
                incoming_session_id.as_deref()
            {
                sqlx::query_scalar::<_, Option<String>>(
                    "SELECT vault_id FROM vault_sessions WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
                )
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten()
            } else {
                None
            };

            let note_vault_id = note_vault_id.filter(|vault_id| can_write_vault(vault_id));

            let effective_vault_id = note_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty() && can_write_vault(v));
            let Some(effective_vault_id) = effective_vault_id else {
                tracing::warn!(
                    email = %email,
                    note_id = %note.id,
                    session_id = ?note.session_id,
                    "Skipping session note upsert missing writable vault_id"
                );
                continue;
            };

            let identity_lock = format!(
                "session_note:{}:{}",
                effective_vault_id,
                incoming_session_id.as_deref().unwrap_or_default()
            );
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(&identity_lock)
                .execute(&mut *tx)
                .await?;

            let existing: Option<(
                String,
                Option<String>,
                Option<String>,
                String,
                Option<Value>,
                i64,
                i64,
            )> = sqlx::query_as(
                "SELECT id, session_id, title, content, crdt_state, updated_at, created_at
                     FROM vault_session_notes
                     WHERE vault_id = $2
                       AND deleted = false
                       AND (id = $1 OR ($3 IS NOT NULL AND session_id = $3))
                     ORDER BY CASE WHEN session_id = $3 THEN 0 ELSE 1 END, updated_at DESC
                     LIMIT 1",
            )
            .bind(&note.id)
            .bind(effective_vault_id)
            .bind(incoming_session_id.as_deref())
            .fetch_optional(&mut *tx)
            .await?;

            let (
                canonical_note_id,
                final_session_id,
                final_title,
                final_content,
                final_crdt_state,
                final_updated_at,
                final_created_at,
            ) = if let Some((
                local_id,
                local_session_id,
                local_title,
                local_content,
                local_crdt_state,
                local_updated_at,
                local_created_at,
            )) = existing
            {
                let local_state_json = local_crdt_state.map(|value| value.to_string());

                let mut local_values = BTreeMap::new();
                local_values.insert(
                    "session_id".to_string(),
                    local_session_id.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert(
                    "title".to_string(),
                    local_title.map(Value::String).unwrap_or(Value::Null),
                );
                local_values.insert("content".to_string(), Value::String(local_content.clone()));

                let preserve_meaningful_content = should_preserve_session_note_content(
                    &note.id,
                    &local_id,
                    &note.content,
                    &local_content,
                );
                if preserve_meaningful_content {
                    tracing::warn!(
                        email = %email,
                        incoming_id = %note.id,
                        canonical_id = %local_id,
                        existing_len = local_content.len(),
                        new_len = note.content.len(),
                        "Prevented empty HTTP-synced session note from replacing canonical content"
                    );
                }

                let mut incoming_values = BTreeMap::new();
                incoming_values.insert(
                    "session_id".to_string(),
                    incoming_session_id
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "title".to_string(),
                    note.title.clone().map(Value::String).unwrap_or(Value::Null),
                );
                incoming_values.insert(
                    "content".to_string(),
                    Value::String(if preserve_meaningful_content {
                        local_content.clone()
                    } else {
                        note.content.clone()
                    }),
                );

                let merged = note_crdt::merge_fields(
                    &local_values,
                    &incoming_values,
                    local_state_json.as_deref(),
                    note.crdt_state.as_deref(),
                    local_updated_at,
                    note.updated_at,
                    "server",
                    actor,
                );

                (
                    local_id,
                    value_to_opt_string(merged.values.get("session_id")),
                    value_to_opt_string(merged.values.get("title")),
                    value_to_string(merged.values.get("content"), &note.content),
                    merged.state_json,
                    normalize_unix_seconds(
                        merged.updated_at.max(note.updated_at).max(local_updated_at),
                    ),
                    local_created_at.min(note.created_at),
                )
            } else {
                (
                    note.id.clone(),
                    incoming_session_id.clone(),
                    note.title.clone(),
                    note.content.clone(),
                    note.crdt_state.clone().or_else(|| {
                        note_crdt::bump_fields(
                            None,
                            &["session_id", "title", "content"],
                            actor,
                            note.updated_at,
                        )
                    }),
                    note.updated_at,
                    note.created_at,
                )
            };

            sqlx::query(
                "INSERT INTO vault_session_notes (id, owner_email, vault_id, session_id, title, content, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, false)
                                 ON CONFLICT (vault_id, session_id)
                                 WHERE session_id IS NOT NULL
                                     AND btrim(session_id) <> '' DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false"
            )
            .bind(&canonical_note_id)
            .bind(email)
            .bind(effective_vault_id)
            .bind(&final_session_id)
            .bind(&final_title)
            .bind(&final_content)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&mut *tx)
            .await?;
        }

        // Upsert transcriptions
        for transcription in &request.transcriptions {
            let effective_session_id = session_id_remap
                .get(&transcription.session_id)
                .cloned()
                .unwrap_or_else(|| transcription.session_id.clone());
            let transcription_vault_id: Option<String> = sqlx::query_scalar::<_, Option<String>>(
                "SELECT vault_id FROM vault_sessions WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
            )
            .bind(&effective_session_id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();

            let transcription_vault_id =
                transcription_vault_id.filter(|vault_id| can_write_vault(vault_id));

            if let Some(vault_id) = transcription_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                sqlx::query(
                    "INSERT INTO vault_transcriptions (id, owner_email, vault_id, session_id, speaker, content, timestamp, updated_at, deleted)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)
                            ON CONFLICT (id, owner_email) DO UPDATE SET
                                vault_id = EXCLUDED.vault_id,
                        session_id = EXCLUDED.session_id,
                        speaker = EXCLUDED.speaker,
                        content = EXCLUDED.content,
                        timestamp = EXCLUDED.timestamp,
                        updated_at = EXCLUDED.updated_at,
                        deleted = false"
                )
                .bind(&transcription.id)
                .bind(email)
                .bind(vault_id)
                .bind(&effective_session_id)
                .bind(&transcription.speaker)
                .bind(&transcription.content)
                .bind(transcription.timestamp)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            } else {
                tracing::warn!(
                    email = %email,
                    transcription_id = %transcription.id,
                    session_id = %transcription.session_id,
                    "Skipping transcription upsert missing writable vault_id"
                );
                continue;
            }
        }

        // Upsert pinned resources
        for resource in &request.pinned_resources {
            let effective_session_id = resource
                .session_id
                .as_ref()
                .and_then(|session_id| session_id_remap.get(session_id).cloned())
                .or_else(|| resource.session_id.clone());

            let mut resource_vault_id: Option<String> = None;
            if let Some(session_id) = effective_session_id.as_deref() {
                resource_vault_id = sqlx::query_scalar::<_, Option<String>>(
                    "SELECT vault_id FROM vault_sessions WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
                )
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten();
                resource_vault_id = resource_vault_id.filter(|vault_id| can_write_vault(vault_id));
            }
            if resource_vault_id.is_none() {
                if let Some(account_id) = resource.account_id.as_deref() {
                    resource_vault_id = sqlx::query_scalar::<_, Option<String>>(
                        "SELECT vault_id FROM vault_accounts WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
                    )
                    .bind(account_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .flatten();
                    resource_vault_id =
                        resource_vault_id.filter(|vault_id| can_write_vault(vault_id));
                }
            }

            if let Some(vault_id) = resource_vault_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                sqlx::query(
                    "INSERT INTO vault_pinned_resources (id, owner_email, vault_id, session_id, account_id, resource_type, title, content, url, timestamp, updated_at, deleted)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false)
                            ON CONFLICT (id, owner_email) DO UPDATE SET
                                vault_id = EXCLUDED.vault_id,
                        session_id = EXCLUDED.session_id,
                        account_id = EXCLUDED.account_id,
                        resource_type = EXCLUDED.resource_type,
                        title = EXCLUDED.title,
                        content = EXCLUDED.content,
                        url = EXCLUDED.url,
                        timestamp = EXCLUDED.timestamp,
                        updated_at = EXCLUDED.updated_at,
                        deleted = false"
                )
                .bind(&resource.id)
                .bind(email)
                .bind(vault_id)
                .bind(&effective_session_id)
                .bind(&resource.account_id)
                .bind(&resource.resource_type)
                .bind(&resource.title)
                .bind(&resource.content)
                .bind(&resource.url)
                .bind(resource.timestamp)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            } else {
                tracing::warn!(
                    email = %email,
                    resource_id = %resource.id,
                    "Skipping pinned resource upsert missing writable vault_id"
                );
                continue;
            }
        }

        // Upsert people before link tables, and remap duplicate client person IDs
        // onto the canonical server person ID for that vault/email.
        let mut person_id_remap: HashMap<String, String> = HashMap::new();
        for person in &request.people {
            if !can_write_vault(&person.vault_id) {
                tracing::warn!(
                    email = %email,
                    person_id = %person.id,
                    vault_id = %person.vault_id,
                    "Skipping person upsert without writable vault_id"
                );
                continue;
            }

            let resolved_person_id = self
                .upsert_person(
                    &person.id,
                    &person.vault_id,
                    &person.canonical_email,
                    person.name.as_deref(),
                    person.title.as_deref(),
                    person.is_internal,
                    person.internal_user_email.as_deref(),
                    person.created_at,
                    person.updated_at,
                )
                .await?;
            person_id_remap.insert(person.id.clone(), resolved_person_id);
        }

        for link in &request.account_people {
            if !can_write_vault(&link.vault_id) {
                tracing::warn!(
                    email = %email,
                    account_person_id = %link.id,
                    vault_id = %link.vault_id,
                    "Skipping account_person upsert without writable vault_id"
                );
                continue;
            }

            let resolved_person_id = person_id_remap
                .get(&link.person_id)
                .cloned()
                .unwrap_or_else(|| link.person_id.clone());

            self.upsert_account_person(
                &link.id,
                &link.vault_id,
                &link.account_id,
                &resolved_person_id,
                link.override_role.as_deref(),
                link.created_at,
                link.updated_at,
            )
            .await?;
        }

        for link in &request.session_people {
            if !can_write_vault(&link.vault_id) {
                tracing::warn!(
                    email = %email,
                    session_person_id = %link.id,
                    vault_id = %link.vault_id,
                    "Skipping session_person upsert without writable vault_id"
                );
                continue;
            }

            let resolved_person_id = person_id_remap
                .get(&link.person_id)
                .cloned()
                .unwrap_or_else(|| link.person_id.clone());
            let resolved_session_id = session_id_remap
                .get(&link.session_id)
                .cloned()
                .unwrap_or_else(|| link.session_id.clone());

            self.upsert_session_person(
                &link.id,
                &link.vault_id,
                &resolved_session_id,
                &resolved_person_id,
                link.response_status.as_deref(),
                link.is_self,
                link.attendees_omitted,
                link.source_event_id.as_deref(),
                link.created_at,
                link.updated_at,
            )
            .await?;
        }

        // Mark deleted accounts
        for account_id in &request.deleted_account_ids {
            sqlx::query(
                "UPDATE vault_accounts SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(account_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted account notes
        for note_id in &request.deleted_note_ids {
            sqlx::query(
                "UPDATE vault_account_notes SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(note_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted account comments
        for comment_id in &request.deleted_comment_ids {
            sqlx::query(
                "UPDATE vault_account_comments SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(comment_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted account tasks
        for task_id in &request.deleted_task_ids {
            sqlx::query(
                "UPDATE vault_account_tasks SET deleted = true, updated_at = $2
                 WHERE id = $1
                   AND vault_id = ANY($3)
                   AND COALESCE(updated_at, 0) < $2",
            )
            .bind(task_id)
            .bind(now)
            .bind(&writable_vault_ids)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted sessions
        for session_id in &request.deleted_session_ids {
            sqlx::query(
                "UPDATE vault_sessions SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(session_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted session notes
        for note_id in &request.deleted_session_note_ids {
            sqlx::query(
                "UPDATE vault_session_notes SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(note_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted transcriptions
        for transcription_id in &request.deleted_transcription_ids {
            sqlx::query(
                "UPDATE vault_transcriptions SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(transcription_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        // Mark deleted pinned resources
        for resource_id in &request.deleted_pinned_resource_ids {
            sqlx::query(
                "UPDATE vault_pinned_resources SET deleted = true, updated_at = $2
                 WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
            )
            .bind(resource_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        for session_person_id in &request.deleted_session_person_ids {
            if let Some(vault_id) = self.get_session_person_vault_id(session_person_id).await? {
                if can_write_vault(&vault_id) {
                    self.delete_session_person(session_person_id, &vault_id)
                        .await?;
                }
            }
        }

        for account_person_id in &request.deleted_account_person_ids {
            if let Some(vault_id) = self.get_account_person_vault_id(account_person_id).await? {
                if can_write_vault(&vault_id) {
                    self.delete_account_person(account_person_id, &vault_id)
                        .await?;
                }
            }
        }

        for person_id in &request.deleted_person_ids {
            if let Some(vault_id) = self.get_person_vault_id(person_id).await? {
                if can_write_vault(&vault_id) {
                    self.delete_person(person_id, &vault_id).await?;
                }
            }
        }

        tx.commit().await?;
        debug!(
            email = %email,
            accounts = request.accounts.len(),
            account_notes = request.account_notes.len(),
            account_tasks = request.account_tasks.len(),
            sessions = request.sessions.len(),
            session_notes = request.session_notes.len(),
            transcriptions = request.transcriptions.len(),
            pinned_resources = request.pinned_resources.len(),
            people = request.people.len(),
            account_people = request.account_people.len(),
            session_people = request.session_people.len(),
            stage_transitions = new_stage_transitions.len(),
            "Upserted user data"
        );

        Ok((now, new_stage_transitions))
    }

    // ========================================================================
    // Vault Vocabulary & Acronyms
    // ========================================================================

    /// Get all vocabulary terms for a vault
    pub async fn get_vault_vocabulary(&self, vault_id: &str) -> Result<OrgVocabulary> {
        let rows: Vec<(String, i64)> = sqlx::query_as(
            "SELECT term, updated_at FROM vault_vocabulary_terms WHERE vault_id = $1 ORDER BY term",
        )
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        let terms: Vec<String> = rows.iter().map(|(term, _)| term.clone()).collect();
        let updated_at = rows.iter().map(|(_, ts)| *ts).max().unwrap_or(0);

        Ok(OrgVocabulary { terms, updated_at })
    }

    /// Add or update vocabulary terms for a vault
    pub async fn upsert_vault_vocabulary(
        &self,
        vault_id: &str,
        org_id: Option<&str>,
        terms: &[String],
        created_by: &str,
    ) -> Result<i64> {
        let now = chrono::Utc::now().timestamp();

        let mut tx = self.pool.begin().await?;

        for term in terms {
            let normalized = term.trim().to_string();
            if normalized.is_empty() {
                continue;
            }

            sqlx::query(
                "INSERT INTO vault_vocabulary_terms (org_id, vault_id, term, created_by, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $5)
                 ON CONFLICT (vault_id, term) DO UPDATE SET updated_at = $5",
            )
            .bind(org_id)
            .bind(vault_id)
            .bind(&normalized)
            .bind(created_by)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;

        info!(vault_id = %vault_id, count = terms.len(), "Upserted vault vocabulary");
        Ok(now)
    }

    /// Get all acronyms for a vault
    pub async fn get_vault_acronyms(&self, vault_id: &str) -> Result<OrgAcronyms> {
        let rows: Vec<(String, String, String, i64)> = sqlx::query_as(
            "SELECT acronym, expansion, created_by, updated_at
             FROM vault_acronyms_terms WHERE vault_id = $1 ORDER BY acronym",
        )
        .bind(vault_id)
        .fetch_all(&self.pool)
        .await?;

        let entries: Vec<OrgAcronymEntry> = rows
            .iter()
            .map(
                |(acronym, expansion, created_by, updated_at)| OrgAcronymEntry {
                    acronym: acronym.clone(),
                    expansion: expansion.clone(),
                    created_by: created_by.clone(),
                    updated_at: *updated_at,
                },
            )
            .collect();

        let updated_at = rows.iter().map(|(_, _, _, ts)| *ts).max().unwrap_or(0);

        Ok(OrgAcronyms {
            entries,
            updated_at,
        })
    }

    /// Add or update acronyms for a vault
    pub async fn upsert_vault_acronyms(
        &self,
        vault_id: &str,
        org_id: Option<&str>,
        entries: &[OrgAcronymEntry],
        created_by: &str,
    ) -> Result<i64> {
        let now = chrono::Utc::now().timestamp();

        let mut tx = self.pool.begin().await?;

        for entry in entries {
            let normalized_acronym = entry.acronym.trim().to_uppercase();
            let normalized_expansion = entry.expansion.trim().to_string();
            if normalized_acronym.is_empty() || normalized_expansion.is_empty() {
                continue;
            }

            sqlx::query(
                "INSERT INTO vault_acronyms_terms (org_id, vault_id, acronym, expansion, created_by, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $6)
                 ON CONFLICT (vault_id, acronym) DO UPDATE SET expansion = $4, updated_at = $6"
            )
            .bind(org_id)
            .bind(vault_id)
            .bind(&normalized_acronym)
            .bind(&normalized_expansion)
            .bind(created_by)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;

        info!(vault_id = %vault_id, count = entries.len(), "Upserted vault acronyms");
        Ok(now)
    }

    /// Get combined vocabulary and acronyms for a vault
    pub async fn get_vault_terms(&self, vault_id: &str) -> Result<OrgTermsSync> {
        let vocabulary = self.get_vault_vocabulary(vault_id).await?;
        let acronyms = self.get_vault_acronyms(vault_id).await?;

        Ok(OrgTermsSync {
            vocabulary,
            acronyms,
        })
    }

    // ========================================================================
    // Individual Mutation Methods (for WebSocket real-time sync)
    // ========================================================================
    // These methods handle single-record mutations from WebSocket messages,
    // enabling real-time persistence without batching through HTTP sync.

    /// Upsert a single account from WebSocket mutation
    pub async fn upsert_account(
        &self,
        email: &str,
        id: &str,
        name: &str,
        slug: Option<&str>,
        vault_id: Option<&str>,
        domain: Option<&str>,
        industry: Option<&str>,
        stage: Option<&str>,
        disqualified_reason: Option<&str>,
        estimated_deal_size: Option<i64>,
        priority: Option<&str>,
        people_overrides: Option<&str>,
        custom_properties: Option<&str>,
        assignees: Option<&[String]>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<Option<CloudAccountStageTransition>> {
        let mut tx = self.pool.begin().await?;
        let transition = Self::upsert_account_on(
            &mut tx,
            email,
            id,
            name,
            slug,
            vault_id,
            domain,
            industry,
            stage,
            disqualified_reason,
            estimated_deal_size,
            priority,
            people_overrides,
            custom_properties,
            assignees,
            created_at,
            updated_at,
        )
        .await?;
        tx.commit().await?;
        Ok(transition)
    }

    pub(crate) async fn upsert_account_on(
        conn: &mut PgConnection,
        email: &str,
        id: &str,
        name: &str,
        slug: Option<&str>,
        vault_id: Option<&str>,
        domain: Option<&str>,
        industry: Option<&str>,
        stage: Option<&str>,
        disqualified_reason: Option<&str>,
        estimated_deal_size: Option<i64>,
        priority: Option<&str>,
        people_overrides: Option<&str>,
        custom_properties: Option<&str>,
        assignees: Option<&[String]>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<Option<CloudAccountStageTransition>> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_accounts"))?;
        let assignees_json = assignees
            .and_then(|value| serde_json::to_string(value).ok())
            .unwrap_or_else(|| "[]".to_string());
        let effective_slug = slug
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| slugify(name));

        // Capture prior stage (if the account already exists and is not deleted)
        // so we can detect stage transitions authored by the incoming mutation.
        let prior_stage: Option<Option<String>> = sqlx::query_scalar(
            "SELECT stage FROM vault_accounts
             WHERE id = $1 AND vault_id = $2 AND deleted = false",
        )
        .bind(id)
        .bind(vault_id)
        .fetch_optional(&mut *conn)
        .await?;
        let prior_stage: Option<String> = prior_stage.flatten();

        sqlx::query(
                "INSERT INTO vault_accounts (id, owner_email, vault_id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size, priority, people_overrides, custom_properties, assignees, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, false)
             ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                vault_id = EXCLUDED.vault_id,
                name = EXCLUDED.name,
                slug = EXCLUDED.slug,
                domain = EXCLUDED.domain,
                industry = EXCLUDED.industry,
                stage = EXCLUDED.stage,
                disqualified_reason = EXCLUDED.disqualified_reason,
                estimated_deal_size = EXCLUDED.estimated_deal_size,
                priority = EXCLUDED.priority,
                people_overrides = EXCLUDED.people_overrides,
                custom_properties = COALESCE(EXCLUDED.custom_properties, vault_accounts.custom_properties),
                assignees = EXCLUDED.assignees,
                updated_at = EXCLUDED.updated_at,
                deleted = false
                 WHERE COALESCE(vault_accounts.updated_at, 0) <= EXCLUDED.updated_at",
        )
        .bind(id)
        .bind(email)
        .bind(vault_id)
        .bind(name)
        .bind(&effective_slug)
        .bind(domain)
        .bind(industry)
        .bind(stage)
        .bind(disqualified_reason)
        .bind(estimated_deal_size)
        .bind(priority)
        .bind(people_overrides)
        .bind(custom_properties)
        .bind(assignees_json)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *conn)
        .await?;

        // Re-read the canonical stage after the upsert. Conflict resolution
        // (updated_at compare) may have rejected the write, in which case
        // post_stage will equal prior_stage and no transition is emitted.
        let post_stage: Option<Option<String>> = sqlx::query_scalar(
            "SELECT stage FROM vault_accounts
             WHERE id = $1 AND vault_id = $2 AND deleted = false",
        )
        .bind(id)
        .bind(vault_id)
        .fetch_optional(&mut *conn)
        .await?;
        let post_stage: Option<String> = post_stage.flatten();

        let transition: Option<CloudAccountStageTransition> = if prior_stage != post_stage {
            let transition_id = uuid::Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO vault_account_stage_transitions
                 (id, owner_email, vault_id, account_id, from_stage, to_stage, transitioned_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (id, owner_email) DO NOTHING",
            )
            .bind(&transition_id)
            .bind(email)
            .bind(vault_id)
            .bind(id)
            .bind(&prior_stage)
            .bind(&post_stage)
            .bind(updated_at)
            .execute(&mut *conn)
            .await?;
            Some(CloudAccountStageTransition {
                id: transition_id,
                account_id: id.to_string(),
                from_stage: prior_stage,
                to_stage: post_stage,
                transitioned_at: updated_at,
                vault_id: Some(vault_id.to_string()),
            })
        } else {
            None
        };

        debug!(email = %email, id = %id, stage_transition = transition.is_some(), "Upserted account via WebSocket");
        Ok(transition)
    }

    /// Delete a single account from WebSocket mutation
    pub async fn delete_account(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_accounts SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted account via WebSocket");
        Ok(())
    }

    /// Targeted update of an account's assignees only. Bumps updated_at and is
    /// gated by conflict resolution so concurrent edits with newer timestamps win.
    pub async fn set_account_assignees(
        &self,
        id: &str,
        assignees: &[String],
        updated_at: i64,
    ) -> Result<()> {
        let assignees_json = serde_json::to_string(assignees).unwrap_or_else(|_| "[]".to_string());
        sqlx::query(
            "UPDATE vault_accounts
             SET assignees = $1, updated_at = $2
             WHERE id = $3
               AND deleted = false
               AND COALESCE(updated_at, 0) <= $2",
        )
        .bind(&assignees_json)
        .bind(updated_at)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Fetch a single account by cloud id.
    pub async fn get_account_by_id(&self, _email: &str, id: &str) -> Result<Option<CloudAccount>> {
        let row: Option<(
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size,
                    priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at
             FROM vault_accounts
             WHERE id = $1 AND deleted = false
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(
            |(
                id,
                name,
                slug,
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority,
                people_overrides,
                custom_properties,
                assignees,
                vault_id,
                created_at,
                updated_at,
            )| CloudAccount {
                id,
                name,
                slug,
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority,
                people_overrides,
                custom_properties,
                assignees: parse_assignees(assignees),
                vault_id,
                created_at,
                updated_at,
            },
        ))
    }

    /// Fetch a single account in a vault by route identifier (id, slug, or name slug).
    pub async fn get_vault_account_by_route_identifier(
        &self,
        vault_id: &str,
        identifier: &str,
    ) -> Result<Option<CloudAccount>> {
        let identifier = identifier.trim();
        if identifier.is_empty() {
            return Ok(None);
        }

        let normalized_identifier = normalize_route_slug(identifier);
        if normalized_identifier.is_empty() {
            return Ok(None);
        }

        let row: Option<(
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, name, slug, domain, industry, stage, disqualified_reason, estimated_deal_size,
                    priority, people_overrides, custom_properties, assignees, vault_id, created_at, updated_at
             FROM vault_accounts
             WHERE vault_id = $1
               AND deleted = false
               AND (
                    id IN (SELECT merged_into FROM vault_accounts old WHERE old.vault_id=$1
                           AND (old.id=$2 OR lower(old.slug)=lower($2)) AND old.merged_into IS NOT NULL)
                    OR id = $2
                    OR slug = $2
                    OR LOWER(slug) = LOWER($2)
                    OR TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(COALESCE(slug, '')), '[^a-z0-9]+', '-', 'g')) = $3
                    OR TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(name), '[^a-z0-9]+', '-', 'g')) = $3
               )
             ORDER BY
               CASE
                 WHEN id = $2 THEN 0
                 WHEN slug = $2 THEN 1
                 WHEN LOWER(slug) = LOWER($2) THEN 2
                 WHEN TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(COALESCE(slug, '')), '[^a-z0-9]+', '-', 'g')) = $3 THEN 3
                 ELSE 4
               END,
               updated_at DESC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(identifier)
        .bind(&normalized_identifier)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(
            |(
                id,
                name,
                slug,
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority,
                people_overrides,
                custom_properties,
                assignees,
                vault_id,
                created_at,
                updated_at,
            )| CloudAccount {
                id,
                name,
                slug,
                domain,
                industry,
                stage,
                disqualified_reason,
                estimated_deal_size,
                priority,
                people_overrides,
                custom_properties,
                assignees: parse_assignees(assignees),
                vault_id,
                created_at,
                updated_at,
            },
        ))
    }

    /// Generate a unique session slug within a vault, appending a numeric suffix on collision.
    pub async fn generate_unique_session_slug(
        &self,
        title: &str,
        vault_id: &str,
        owner_email: &str,
        exclude_session_id: Option<&str>,
    ) -> Result<String> {
        let mut connection = self.pool.acquire().await?;
        Self::generate_unique_session_slug_on_connection(
            &mut connection,
            title,
            vault_id,
            owner_email,
            exclude_session_id,
        )
        .await
    }

    async fn generate_unique_session_slug_on_connection(
        connection: &mut PgConnection,
        title: &str,
        vault_id: &str,
        owner_email: &str,
        exclude_session_id: Option<&str>,
    ) -> Result<String> {
        let base = slugify(title);
        let mut slug = base.clone();
        let mut counter = 2u32;
        loop {
            // Match idx_vault_sessions_slug: soft-deleted rows still reserve
            // their slugs so restoring them cannot introduce a collision.
            let existing: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM vault_sessions WHERE vault_id = $1 AND owner_email = $2 AND slug = $3 AND ($4::text IS NULL OR id != $4)",
            )
            .bind(vault_id)
            .bind(owner_email)
            .bind(&slug)
            .bind(exclude_session_id)
            .fetch_optional(&mut *connection)
            .await?;

            if existing.is_none() {
                return Ok(slug);
            }
            slug = format!("{}-{}", base, counter);
            counter += 1;
        }
    }

    /// Upsert a single session from WebSocket mutation
    pub async fn upsert_session(
        &self,
        email: &str,
        id: &str,
        account_id: Option<&str>,
        vault_id: Option<&str>,
        title: Option<&str>,
        slug: Option<&str>,
        created_at: i64,
        ended_at: Option<i64>,
        total_duration: Option<i64>,
        metadata: Option<&str>,
        calendar_event_id: Option<&str>,
        calendar_event_status: Option<&str>,
        calendar_event_summary: Option<&str>,
        calendar_event_start: Option<&str>,
        calendar_event_end: Option<&str>,
        meeting_class: Option<&str>,
        updated_at: i64,
    ) -> Result<()> {
        let vault_id = vault_id
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_sessions"))?;
        let calendar_event_id = calendar_event_id.map(str::trim).filter(|v| !v.is_empty());
        let calendar_event_status = calendar_event_status
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let calendar_event_summary = calendar_event_summary
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let calendar_event_start = calendar_event_start
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let calendar_event_end = calendar_event_end.map(str::trim).filter(|v| !v.is_empty());
        let meeting_class = meeting_class
            .map(str::trim)
            .filter(|value| matches!(*value, "internal" | "partner" | "external"));

        let effective_id: String = if let Some(event_id) = calendar_event_id {
            let existing_id: Option<String> = sqlx::query_scalar(
                "SELECT id FROM vault_sessions
                 WHERE owner_email = $1 AND calendar_event_id = $2 AND vault_id = $3
                 ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
                 LIMIT 1",
            )
            .bind(email)
            .bind(event_id)
            .bind(vault_id)
            .fetch_optional(&self.pool)
            .await?
            .flatten();
            existing_id.unwrap_or_else(|| id.to_string())
        } else {
            id.to_string()
        };

        let scoped_account_id =
            if let Some(account_id) = account_id.map(str::trim).filter(|value| !value.is_empty()) {
                let account_in_session_vault: bool = sqlx::query_scalar(
                    "SELECT EXISTS(
                   SELECT 1 FROM vault_accounts
                   WHERE id = $1 AND vault_id = $2 AND ida_is_live_account_ref(vault_accounts)
                 )",
                )
                .bind(account_id)
                .bind(vault_id)
                .fetch_one(&self.pool)
                .await?;
                if account_in_session_vault {
                    Some(account_id)
                } else {
                    warn!(
                        email = %email,
                        session_id = %id,
                        account_id = %account_id,
                        vault_id = %vault_id,
                        "Dropping cross-workspace account reference from realtime session"
                    );
                    None
                }
            } else {
                None
            };

        sqlx::query(
            "INSERT INTO vault_sessions (id, owner_email, account_id, vault_id, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at, deleted)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, false)
                 ON CONFLICT ON CONSTRAINT vault_sessions_pkey DO UPDATE SET
                     vault_id = EXCLUDED.vault_id,
                     account_id = EXCLUDED.account_id,
                title = EXCLUDED.title,
                slug = EXCLUDED.slug,
                ended_at = EXCLUDED.ended_at,
                total_duration = EXCLUDED.total_duration,
                metadata = EXCLUDED.metadata,
                calendar_event_id = EXCLUDED.calendar_event_id,
                calendar_event_status = EXCLUDED.calendar_event_status,
                calendar_event_summary = EXCLUDED.calendar_event_summary,
                calendar_event_start = EXCLUDED.calendar_event_start,
                calendar_event_end = EXCLUDED.calendar_event_end,
                meeting_class = EXCLUDED.meeting_class,
                updated_at = EXCLUDED.updated_at,
                deleted = false
             WHERE vault_sessions.updated_at < EXCLUDED.updated_at",
        )
        .bind(&effective_id)
        .bind(email)
        .bind(scoped_account_id)
        .bind(vault_id)
        .bind(title)
        .bind(slug)
        .bind(created_at)
        .bind(ended_at)
        .bind(total_duration)
        .bind(metadata)
        .bind(calendar_event_id)
        .bind(calendar_event_status)
        .bind(calendar_event_summary)
        .bind(calendar_event_start)
        .bind(calendar_event_end)
        .bind(meeting_class)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %effective_id, "Upserted session via WebSocket");
        Ok(())
    }

    /// Fetch a single non-deleted session owned by a user.
    pub async fn get_session_by_id_for_owner(
        &self,
        owner_email: &str,
        session_id: &str,
    ) -> Result<Option<CloudSession>> {
        let row = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE id = $1
               AND LOWER(owner_email) = LOWER($2)
               AND deleted = false
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(session_id)
        .bind(owner_email)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(cloud_session_from_row))
    }

    /// Fetch a single non-deleted session by owner/vault/calendar event.
    pub async fn get_session_by_calendar_event_for_owner(
        &self,
        owner_email: &str,
        vault_id: &str,
        event_id: &str,
    ) -> Result<Option<CloudSession>> {
        let row = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE LOWER(owner_email) = LOWER($1)
               AND vault_id = $2
               AND calendar_event_id = $3
               AND deleted = false
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1",
        )
        .bind(owner_email)
        .bind(vault_id)
        .bind(event_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(cloud_session_from_row))
    }

    /// List future linked calendar sessions that may need cancellation/deletion reconciliation.
    pub async fn list_future_linked_calendar_sessions_for_owner(
        &self,
        owner_email: &str,
        vault_id: &str,
        now_ts: i64,
    ) -> Result<Vec<CloudSession>> {
        let sessions = sqlx::query(
            "SELECT id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at
             FROM vault_sessions
             WHERE LOWER(owner_email) = LOWER($1)
               AND vault_id = $2
               AND calendar_event_id IS NOT NULL
               AND TRIM(calendar_event_id) <> ''
               AND COALESCE(calendar_event_status, 'confirmed') NOT IN ('cancelled', 'canceled', 'deleted')
               AND (
                    NULLIF(TRIM(calendar_event_end), '') IS NULL
                    OR CASE
                        WHEN TRIM(calendar_event_end) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}($|[T[:space:]])'
                        THEN CAST(EXTRACT(EPOCH FROM TRIM(calendar_event_end)::timestamptz) AS BIGINT) > $3
                        ELSE true
                    END
               )
               AND deleted = false
             ORDER BY updated_at ASC",
        )
        .bind(owner_email)
        .bind(vault_id)
        .bind(now_ts)
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(cloud_session_from_row)
        .collect();

        Ok(sessions)
    }

    /// Update calendar metadata for a session if any calendar-owned field changed.
    pub async fn sync_session_calendar_event_for_owner(
        &self,
        owner_email: &str,
        session_id: &str,
        event_summary: &str,
        event_start: &str,
        event_end: &str,
        event_status: Option<&str>,
        meeting_class: Option<&str>,
        updated_at: i64,
    ) -> Result<Option<CloudSession>> {
        let normalized_status = event_status
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("confirmed");
        let normalized_meeting_class = meeting_class
            .map(str::trim)
            .filter(|value| matches!(*value, "internal" | "partner" | "external"));

        let row = sqlx::query(
            "UPDATE vault_sessions
             SET calendar_event_summary = $3,
                 calendar_event_start = $4,
                 calendar_event_end = $5,
                 calendar_event_status = $6,
                 meeting_class = COALESCE($7, meeting_class),
                 created_at = CASE
                     WHEN TRIM($4) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}($|[T[:space:]])'
                     THEN CAST(EXTRACT(EPOCH FROM TRIM($4)::timestamptz) AS BIGINT)
                     ELSE created_at
                 END,
                 title = COALESCE(NULLIF($3, ''), title),
                 updated_at = $8
             WHERE id = $1
               AND LOWER(owner_email) = LOWER($2)
               AND deleted = false
               AND (
                    calendar_event_summary IS DISTINCT FROM $3
                    OR calendar_event_start IS DISTINCT FROM $4
                    OR calendar_event_end IS DISTINCT FROM $5
                    OR calendar_event_status IS DISTINCT FROM $6
                    OR ($7::text IS NOT NULL AND meeting_class IS DISTINCT FROM $7)
               )
             RETURNING id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at",
        )
        .bind(session_id)
        .bind(owner_email)
        .bind(event_summary)
        .bind(event_start)
        .bind(event_end)
        .bind(normalized_status)
        .bind(normalized_meeting_class)
        .bind(updated_at)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(cloud_session_from_row))
    }

    /// Mark a linked calendar event status while preserving event title/time fields.
    pub async fn set_session_calendar_status_for_owner(
        &self,
        owner_email: &str,
        session_id: &str,
        event_status: &str,
        updated_at: i64,
    ) -> Result<Option<CloudSession>> {
        let normalized_status = event_status.trim();
        if normalized_status.is_empty() {
            return Ok(None);
        }

        let row = sqlx::query(
            "UPDATE vault_sessions
             SET calendar_event_status = $3,
                 updated_at = $4
             WHERE id = $1
               AND LOWER(owner_email) = LOWER($2)
               AND deleted = false
               AND calendar_event_status IS DISTINCT FROM $3
             RETURNING id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at",
        )
        .bind(session_id)
        .bind(owner_email)
        .bind(normalized_status)
        .bind(updated_at)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(cloud_session_from_row))
    }

    /// Link a session to an account without disturbing calendar metadata.
    pub async fn link_session_to_account_for_owner(
        &self,
        owner_email: &str,
        session_id: &str,
        account_id: &str,
        updated_at: i64,
    ) -> Result<Option<CloudSession>> {
        let account_id = account_id.trim();
        if account_id.is_empty() {
            return Ok(None);
        }

        let row = sqlx::query(
            "UPDATE vault_sessions
             SET account_id = $3,
                 updated_at = $4
             WHERE id = $1
               AND LOWER(owner_email) = LOWER($2)
               AND deleted = false
               AND account_id IS DISTINCT FROM $3
             RETURNING id, account_id, vault_id, owner_email, title, slug, created_at, ended_at, total_duration, metadata, calendar_event_id, calendar_event_status, calendar_event_summary, calendar_event_start, calendar_event_end, meeting_class, updated_at",
        )
        .bind(session_id)
        .bind(owner_email)
        .bind(account_id)
        .bind(updated_at)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(cloud_session_from_row))
    }

    /// Delete a single session from WebSocket mutation
    pub async fn delete_session(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_sessions SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted session via WebSocket");
        Ok(())
    }

    /// Upsert a single account note from WebSocket mutation
    pub async fn upsert_account_note(
        &self,
        email: &str,
        id: &str,
        account_id: &str,
        title: Option<&str>,
        content: &str,
        crdt_state: Option<&str>,
        incoming_actor: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let actor = incoming_actor.unwrap_or("server");
        let vault_id = sqlx::query_scalar::<_, String>(
            "SELECT vault_id FROM vault_accounts
             WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;

        // Load the existing row by (id, vault_id) so collaborative edits across users
        // in the same vault merge correctly and don't trip unique indexes.
        let existing: Option<(String, Option<String>, String, Option<Value>, i64, i64)> =
            sqlx::query_as(
                "SELECT account_id, title, content, crdt_state, updated_at, created_at
                 FROM vault_account_notes
                 WHERE id = $1 AND vault_id = $2
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(id)
            .bind(&vault_id)
            .fetch_optional(&self.pool)
            .await?;

        let (
            final_account_id,
            final_title,
            final_content,
            final_crdt_state,
            final_updated_at,
            final_created_at,
        ) = if let Some((
            local_account_id,
            local_title,
            local_content,
            local_crdt_state,
            local_updated_at,
            local_created_at,
        )) = existing
        {
            let local_state_json = local_crdt_state.map(|value| value.to_string());
            let mut local_values = BTreeMap::new();
            local_values.insert("account_id".to_string(), Value::String(local_account_id));
            local_values.insert(
                "title".to_string(),
                local_title.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert("content".to_string(), Value::String(local_content));

            let mut incoming_values = BTreeMap::new();
            incoming_values.insert(
                "account_id".to_string(),
                Value::String(account_id.to_string()),
            );
            incoming_values.insert(
                "title".to_string(),
                title
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert("content".to_string(), Value::String(content.to_string()));

            let merged = note_crdt::merge_fields(
                &local_values,
                &incoming_values,
                local_state_json.as_deref(),
                crdt_state,
                local_updated_at,
                updated_at,
                "server",
                actor,
            );

            (
                value_to_string(merged.values.get("account_id"), account_id),
                value_to_opt_string(merged.values.get("title")),
                value_to_string(merged.values.get("content"), content),
                merged.state_json,
                normalize_unix_seconds(merged.updated_at.max(updated_at).max(local_updated_at)),
                local_created_at.min(created_at),
            )
        } else {
            (
                account_id.to_string(),
                title.map(|value| value.to_string()),
                content.to_string(),
                crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["account_id", "title", "content"],
                        actor,
                        updated_at,
                    )
                }),
                updated_at,
                created_at,
            )
        };

        let vault_id = vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_account_notes"))?;

        {
            sqlx::query(
                "INSERT INTO vault_account_notes (id, owner_email, account_id, vault_id, title, content, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, false)
                 ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                    account_id = EXCLUDED.account_id,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false"
            )
            .bind(id)
            .bind(email)
            .bind(&final_account_id)
            .bind(&vault_id)
            .bind(&final_title)
            .bind(&final_content)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&self.pool)
            .await?;
        }

        debug!(email = %email, id = %id, "Upserted account note via WebSocket");
        Ok(())
    }

    /// Fetch a single account note for a user by cloud id.
    pub async fn get_account_note_by_id(
        &self,
        email: &str,
        id: &str,
    ) -> Result<Option<CloudAccountNote>> {
        let row: Option<(
            String,
            String,
            Option<String>,
            String,
            Option<Value>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, account_id, title, content, crdt_state, created_at, updated_at
             FROM vault_account_notes
             WHERE owner_email = $1 AND id = $2 AND deleted = false
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(email)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(
            |(id, account_id, title, content, crdt_state, created_at, updated_at)| {
                CloudAccountNote {
                    id,
                    account_id,
                    title,
                    content,
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        ))
    }

    /// Delete a single account note from WebSocket mutation
    pub async fn delete_account_note(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_account_notes SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted account note via WebSocket");
        Ok(())
    }

    /// Upsert a single account comment from WebSocket mutation
    pub async fn upsert_account_comment(
        &self,
        email: &str,
        id: &str,
        account_id: &str,
        parent_id: Option<&str>,
        author_email: Option<&str>,
        content: &str,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        let vault_id = sqlx::query_scalar::<_, String>(
            "SELECT vault_id FROM vault_accounts
             WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(account_id)
        .fetch_optional(&mut *tx)
        .await?;

        let vault_id = vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_account_comments"))?;

        let comment_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM vault_account_comments
                WHERE id = $1 AND vault_id = $2 AND deleted = false
             )",
        )
        .bind(id)
        .bind(&vault_id)
        .fetch_one(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO vault_account_comments (id, owner_email, vault_id, account_id, parent_id, author_email, content, created_at, updated_at, deleted)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
                 ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                vault_id = EXCLUDED.vault_id,
                account_id = EXCLUDED.account_id,
                parent_id = EXCLUDED.parent_id,
                author_email = EXCLUDED.author_email,
                content = EXCLUDED.content,
                created_at = LEAST(vault_account_comments.created_at, EXCLUDED.created_at),
                updated_at = EXCLUDED.updated_at,
                deleted = false
             WHERE vault_account_comments.updated_at < EXCLUDED.updated_at",
        )
        .bind(id)
        .bind(email)
        .bind(&vault_id)
        .bind(account_id)
        .bind(parent_id)
        .bind(author_email)
        .bind(content)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;

        if !comment_exists {
            Self::enqueue_account_comment_notifications(
                &mut tx,
                email,
                &vault_id,
                account_id,
                id,
                content,
                Utc::now().timestamp(),
            )
            .await?;
        }
        tx.commit().await?;

        debug!(email = %email, id = %id, "Upserted account comment via WebSocket");
        Ok(())
    }

    /// Delete a single account comment from WebSocket mutation
    pub async fn delete_account_comment(
        &self,
        email: &str,
        id: &str,
        updated_at: i64,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE vault_account_comments SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted account comment via WebSocket");
        Ok(())
    }

    /// Upsert a single account task from WebSocket mutation
    pub async fn upsert_account_task(
        &self,
        email: &str,
        id: &str,
        requested_vault_id: &str,
        account_id: &str,
        title: &str,
        details: Option<&str>,
        due_date: Option<&str>,
        status: &str,
        completed: bool,
        assignees: &[String],
        crdt_state: Option<&str>,
        incoming_actor: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let actor = incoming_actor.unwrap_or("server");
        let assignees_json = serde_json::to_string(assignees).unwrap_or_else(|_| "[]".to_string());

        // Never infer an accountless task's workspace from an arbitrary user
        // membership. New clients send an explicit scope; linked legacy
        // clients may still derive it from their parent account.
        let vault_id: Option<String> = if !requested_vault_id.trim().is_empty() {
            Some(requested_vault_id.trim().to_string())
        } else if !account_id.is_empty() {
            sqlx::query_scalar::<_, String>(
                "SELECT vault_id FROM vault_accounts
                 WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) AND vault_id IS NOT NULL
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(account_id)
            .fetch_optional(&self.pool)
            .await?
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        } else {
            None
        };

        let vault_id = vault_id
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_account_tasks"))?;

        if !account_id.is_empty() {
            let account_in_task_vault: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                   SELECT 1 FROM vault_accounts
                   WHERE id = $1 AND vault_id = $2 AND ida_is_live_account_ref(vault_accounts)
                 )",
            )
            .bind(account_id)
            .bind(&vault_id)
            .fetch_one(&self.pool)
            .await?;
            if !account_in_task_vault {
                anyhow::bail!("Task account is outside the requested workspace");
            }
        }

        let id_exists_in_other_vault: bool = sqlx::query_scalar(
            "SELECT EXISTS(
               SELECT 1 FROM vault_account_tasks
               WHERE id = $1 AND vault_id <> $2
             )",
        )
        .bind(id)
        .bind(&vault_id)
        .fetch_one(&self.pool)
        .await?;
        if id_exists_in_other_vault {
            anyhow::bail!("Task id is already owned by another workspace");
        }

        let existing: Option<(
            String,
            String,
            Option<String>,
            Option<String>,
            String,
            bool,
            Option<String>,
            Option<Value>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT account_id, title, details, due_date, status, completed, assignees, crdt_state, updated_at, created_at
             FROM vault_account_tasks
             WHERE id = $1 AND owner_email = $2 AND vault_id = $3
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(id)
        .bind(email)
        .bind(&vault_id)
        .fetch_optional(&self.pool)
        .await?;

        let (
            final_account_id,
            final_title,
            final_details,
            final_due_date,
            final_status,
            final_completed,
            final_assignees_json,
            final_crdt_state,
            final_updated_at,
            final_created_at,
        ) = if let Some((
            local_account_id,
            local_title,
            local_details,
            local_due_date,
            local_status,
            local_completed,
            local_assignees,
            local_crdt_state,
            local_updated_at,
            local_created_at,
        )) = existing
        {
            let local_state_json = local_crdt_state.map(|value| value.to_string());
            let local_assignees_vec = parse_assignees(local_assignees);

            let mut local_values = BTreeMap::new();
            local_values.insert("account_id".to_string(), Value::String(local_account_id));
            local_values.insert("title".to_string(), Value::String(local_title));
            local_values.insert(
                "details".to_string(),
                local_details.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert(
                "due_date".to_string(),
                local_due_date.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert("status".to_string(), Value::String(local_status));
            local_values.insert("completed".to_string(), Value::Bool(local_completed));
            local_values.insert(
                "assignees".to_string(),
                serde_json::to_value(local_assignees_vec).unwrap_or(Value::Array(vec![])),
            );

            let mut incoming_values = BTreeMap::new();
            incoming_values.insert(
                "account_id".to_string(),
                Value::String(account_id.to_string()),
            );
            incoming_values.insert("title".to_string(), Value::String(title.to_string()));
            incoming_values.insert(
                "details".to_string(),
                details
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert(
                "due_date".to_string(),
                due_date
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert("status".to_string(), Value::String(status.to_string()));
            incoming_values.insert("completed".to_string(), Value::Bool(completed));
            incoming_values.insert(
                "assignees".to_string(),
                serde_json::to_value(assignees).unwrap_or(Value::Array(vec![])),
            );

            let merged = note_crdt::merge_fields(
                &local_values,
                &incoming_values,
                local_state_json.as_deref(),
                crdt_state,
                local_updated_at,
                updated_at,
                "server",
                actor,
            );

            let merged_assignees_json = serde_json::to_string(
                &merged
                    .values
                    .get("assignees")
                    .cloned()
                    .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
                    .unwrap_or_else(|| assignees.to_vec()),
            )
            .unwrap_or_else(|_| assignees_json.clone());

            (
                value_to_string(merged.values.get("account_id"), account_id),
                value_to_string(merged.values.get("title"), title),
                value_to_opt_string(merged.values.get("details")),
                value_to_opt_string(merged.values.get("due_date")),
                value_to_string(merged.values.get("status"), status),
                value_to_bool(merged.values.get("completed"), completed),
                merged_assignees_json,
                merged.state_json,
                normalize_unix_seconds(merged.updated_at.max(updated_at).max(local_updated_at)),
                local_created_at.min(created_at),
            )
        } else {
            (
                account_id.to_string(),
                title.to_string(),
                details.map(|value| value.to_string()),
                due_date.map(|value| value.to_string()),
                status.to_string(),
                completed,
                assignees_json,
                crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &[
                            "account_id",
                            "title",
                            "details",
                            "due_date",
                            "status",
                            "completed",
                            "assignees",
                        ],
                        actor,
                        updated_at,
                    )
                }),
                updated_at,
                created_at,
            )
        };

        sqlx::query(
                "INSERT INTO vault_account_tasks (id, owner_email, vault_id, account_id, title, details, due_date, status, completed, assignees, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, false)
             ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                vault_id = EXCLUDED.vault_id,
                account_id = EXCLUDED.account_id,
                title = EXCLUDED.title,
                details = EXCLUDED.details,
                due_date = EXCLUDED.due_date,
                status = EXCLUDED.status,
                completed = EXCLUDED.completed,
                assignees = EXCLUDED.assignees,
                crdt_state = EXCLUDED.crdt_state,
                updated_at = EXCLUDED.updated_at,
                deleted = false",
        )
        .bind(id)
        .bind(email)
        .bind(&vault_id)
        .bind(&final_account_id)
        .bind(&final_title)
        .bind(&final_details)
        .bind(&final_due_date)
        .bind(&final_status)
        .bind(final_completed)
        .bind(&final_assignees_json)
        .bind(&final_crdt_state)
        .bind(final_created_at)
        .bind(final_updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Upserted account task via WebSocket");
        Ok(())
    }

    /// Delete a single account task from WebSocket mutation
    pub async fn delete_account_task(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        let Some(vault_id) = self.get_account_task_vault_id(id).await? else {
            return Ok(());
        };
        sqlx::query(
            "UPDATE vault_account_tasks SET deleted = true, updated_at = $2
             WHERE id = $1
               AND vault_id = $3
               AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .bind(&vault_id)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted account task via WebSocket");
        Ok(())
    }

    /// Resolve the vault scope for an account cloud ID.
    pub async fn get_account_vault_id(&self, account_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_accounts
             WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(account_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for an account task cloud ID.
    /// Includes deleted rows to support delete fanout routing.
    pub async fn get_account_task_vault_id(&self, task_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_account_tasks
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the primary vault for a user by email (oldest membership).
    pub async fn get_user_primary_vault_id(&self, email: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vm.vault_id FROM vault_members vm
             WHERE LOWER(vm.email) = LOWER($1)
             ORDER BY vm.created_at ASC
             LIMIT 1",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for a session cloud ID.
    pub async fn get_session_vault_id(&self, session_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_sessions
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for an account note cloud ID.
    pub async fn get_account_note_vault_id(&self, note_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_account_notes
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(note_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for an account comment cloud ID.
    pub async fn get_account_comment_vault_id(&self, comment_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_account_comments
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(comment_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for a session note cloud ID.
    pub async fn get_session_note_vault_id(&self, note_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_session_notes
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(note_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for a transcription cloud ID.
    pub async fn get_transcription_vault_id(
        &self,
        transcription_id: &str,
    ) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_transcriptions
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(transcription_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Resolve the vault scope for a pinned resource cloud ID.
    pub async fn get_pinned_resource_vault_id(&self, resource_id: &str) -> Result<Option<String>> {
        let vault_id: Option<String> = sqlx::query_scalar(
            "SELECT vault_id FROM vault_pinned_resources
             WHERE id = $1 AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(resource_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(vault_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()))
    }

    /// Upsert a single session note from WebSocket mutation
    pub async fn upsert_session_note(
        &self,
        email: &str,
        id: &str,
        session_id: Option<&str>,
        title: Option<&str>,
        content: &str,
        crdt_state: Option<&str>,
        incoming_actor: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<CloudSessionNote> {
        let actor = incoming_actor.unwrap_or("server");

        let vault_id = if let Some(session_id) = session_id {
            sqlx::query_scalar::<_, String>(
                "SELECT vault_id FROM vault_sessions
                 WHERE id = $1 AND deleted = false AND vault_id IS NOT NULL
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?
        } else {
            None
        };

        let vault_id = vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_session_notes"))?;

        // Serialize canonical-ID selection and CRDT merge for this logical
        // note. The unique index alone prevents two rows, but without this
        // lock two concurrent first writes could both miss the pre-read and
        // let ON CONFLICT replace content without merging it.
        let mut tx = self.pool.begin().await?;
        let identity_lock = format!(
            "session_note:{}:{}",
            vault_id,
            session_id.unwrap_or_default()
        );
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(&identity_lock)
            .execute(&mut *tx)
            .await?;

        let existing: Option<(
            String,
            Option<String>,
            Option<String>,
            String,
            Option<Value>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, session_id, title, content, crdt_state, updated_at, created_at
                 FROM vault_session_notes
                 WHERE vault_id = $2
                   AND deleted = false
                   AND (id = $1 OR ($3 IS NOT NULL AND session_id = $3))
                 ORDER BY CASE WHEN session_id = $3 THEN 0 ELSE 1 END, updated_at DESC
                 LIMIT 1",
        )
        .bind(id)
        .bind(&vault_id)
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?;

        let (
            canonical_id,
            final_session_id,
            final_title,
            final_content,
            final_crdt_state,
            final_updated_at,
            final_created_at,
        ) = if let Some((
            local_id,
            local_session_id,
            local_title,
            local_content,
            local_crdt_state,
            local_updated_at,
            local_created_at,
        )) = existing
        {
            let local_state_json = local_crdt_state.map(|value| value.to_string());

            let mut local_values = BTreeMap::new();
            local_values.insert(
                "session_id".to_string(),
                local_session_id.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert(
                "title".to_string(),
                local_title.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert("content".to_string(), Value::String(local_content.clone()));

            let preserve_meaningful_content =
                should_preserve_session_note_content(id, &local_id, content, &local_content);
            if preserve_meaningful_content {
                tracing::warn!(
                    email = %email,
                    incoming_id = %id,
                    canonical_id = %local_id,
                    existing_len = local_content.len(),
                    new_len = content.len(),
                    "Prevented empty session note from replacing canonical content"
                );
            }

            let mut incoming_values = BTreeMap::new();
            incoming_values.insert(
                "session_id".to_string(),
                session_id
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert(
                "title".to_string(),
                title
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert(
                "content".to_string(),
                Value::String(if preserve_meaningful_content {
                    local_content.clone()
                } else {
                    content.to_string()
                }),
            );

            let merged = note_crdt::merge_fields(
                &local_values,
                &incoming_values,
                local_state_json.as_deref(),
                crdt_state,
                local_updated_at,
                updated_at,
                "server",
                actor,
            );

            (
                local_id,
                value_to_opt_string(merged.values.get("session_id")),
                value_to_opt_string(merged.values.get("title")),
                value_to_string(merged.values.get("content"), content),
                merged.state_json,
                normalize_unix_seconds(merged.updated_at.max(updated_at).max(local_updated_at)),
                local_created_at.min(created_at),
            )
        } else {
            (
                id.to_string(),
                session_id.map(|value| value.to_string()),
                title.map(|value| value.to_string()),
                content.to_string(),
                crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["session_id", "title", "content"],
                        actor,
                        updated_at,
                    )
                }),
                updated_at,
                created_at,
            )
        };

        sqlx::query(
                "INSERT INTO vault_session_notes (id, owner_email, session_id, vault_id, title, content, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, false)
                         ON CONFLICT (vault_id, session_id)
                     WHERE session_id IS NOT NULL
                             AND btrim(session_id) <> '' DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false"
            )
            .bind(&canonical_id)
            .bind(email)
            .bind(&final_session_id)
            .bind(&vault_id)
            .bind(&final_title)
            .bind(&final_content)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;

        debug!(email = %email, incoming_id = %id, canonical_id = %canonical_id, "Upserted canonical session note via WebSocket");
        Ok(CloudSessionNote {
            id: canonical_id,
            session_id: final_session_id,
            title: final_title,
            content: final_content,
            crdt_state: final_crdt_state,
            created_at: final_created_at,
            updated_at: final_updated_at,
        })
    }

    /// Delete a single session note from WebSocket mutation
    pub async fn delete_session_note(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_session_notes SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted session note via WebSocket");
        Ok(())
    }

    /// Fetch the canonical session note after an ACL-checked upsert.
    pub async fn get_session_note_by_identity(
        &self,
        id: &str,
        session_id: Option<&str>,
        writable_vault_ids: &[String],
    ) -> Result<Option<CloudSessionNote>> {
        let row: Option<(
            String,
            Option<String>,
            Option<String>,
            String,
            Option<Value>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT id, session_id, title, content, crdt_state, created_at, updated_at
                 FROM vault_session_notes
                 WHERE deleted = false
                   AND vault_id = ANY($3)
                   AND (id = $1 OR ($2 IS NOT NULL AND session_id = $2))
                 ORDER BY CASE WHEN session_id = $2 THEN 0 ELSE 1 END, updated_at DESC
                 LIMIT 1",
        )
        .bind(id)
        .bind(session_id)
        .bind(writable_vault_ids)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(
            |(id, session_id, title, content, crdt_state, created_at, updated_at)| {
                CloudSessionNote {
                    id,
                    session_id,
                    title,
                    content,
                    crdt_state: json_value_to_string(crdt_state),
                    created_at,
                    updated_at,
                }
            },
        ))
    }

    /// Upsert a single transcription from WebSocket mutation
    pub async fn upsert_transcription(
        &self,
        email: &str,
        id: &str,
        session_id: &str,
        speaker: &str,
        content: &str,
        timestamp: i64,
        updated_at: i64,
    ) -> Result<()> {
        let vault_id = sqlx::query_scalar::<_, String>(
            "SELECT vault_id FROM vault_sessions
             WHERE id = $1 AND deleted = false AND vault_id IS NOT NULL
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?;

        let vault_id = vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_transcriptions"))?;

        sqlx::query(
                "INSERT INTO vault_transcriptions (id, owner_email, session_id, vault_id, speaker, content, timestamp, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)
                      ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    speaker = EXCLUDED.speaker,
                    content = EXCLUDED.content,
                    timestamp = EXCLUDED.timestamp,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false
                 WHERE COALESCE(vault_transcriptions.updated_at, 0) < EXCLUDED.updated_at"
            )
            .bind(id)
            .bind(email)
            .bind(session_id)
            .bind(&vault_id)
            .bind(speaker)
            .bind(content)
            .bind(timestamp)
            .bind(updated_at)
            .execute(&self.pool)
            .await?;

        debug!(email = %email, id = %id, "Upserted transcription via WebSocket");
        Ok(())
    }

    /// Delete a single transcription from WebSocket mutation
    pub async fn delete_transcription(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_transcriptions SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted transcription via WebSocket");
        Ok(())
    }

    /// Upsert a single pinned resource from WebSocket mutation
    pub async fn upsert_pinned_resource(
        &self,
        email: &str,
        id: &str,
        session_id: Option<&str>,
        account_id: Option<&str>,
        resource_type: &str,
        title: &str,
        content: &str,
        url: Option<&str>,
        timestamp: i64,
        updated_at: i64,
    ) -> Result<ida_sync::PinnedResourceData> {
        // Older clients omitted both parents when renaming a session pin. Recover
        // its existing scope rather than rejecting it or clearing its associations.
        // An unknown resource still needs an explicit parent to establish scope.
        let existing_scope: Option<(String, Option<String>, Option<String>)> =
            if session_id.is_none() && account_id.is_none() {
                sqlx::query_as(
                    "SELECT vault_id, session_id, account_id FROM vault_pinned_resources
                     WHERE id = $1 AND vault_id IS NOT NULL
                     ORDER BY updated_at DESC LIMIT 1",
                )
                .bind(id)
                .fetch_optional(&self.pool)
                .await?
            } else {
                None
            };
        let session_id = session_id.or_else(|| existing_scope.as_ref()?.1.as_deref());
        let account_id = account_id.or_else(|| existing_scope.as_ref()?.2.as_deref());
        let vault_id = if let Some((vault_id, _, _)) = &existing_scope {
            Some(vault_id.clone())
        } else if let Some(session_id) = session_id {
            sqlx::query_scalar::<_, String>(
                "SELECT vault_id FROM vault_sessions
                 WHERE id = $1 AND deleted = false AND vault_id IS NOT NULL
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?
        } else if let Some(account_id) = account_id {
            sqlx::query_scalar::<_, String>(
                "SELECT vault_id FROM vault_accounts
                 WHERE id = $1 AND ida_is_live_account_ref(vault_accounts) AND vault_id IS NOT NULL
                 ORDER BY updated_at DESC
                 LIMIT 1",
            )
            .bind(account_id)
            .fetch_optional(&self.pool)
            .await?
        } else {
            None
        };

        let vault_id = vault_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_pinned_resources"))?;

        sqlx::query(
                "INSERT INTO vault_pinned_resources (id, owner_email, session_id, account_id, vault_id, resource_type, title, content, url, timestamp, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false)
                      ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    account_id = EXCLUDED.account_id,
                    resource_type = EXCLUDED.resource_type,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    url = EXCLUDED.url,
                    timestamp = EXCLUDED.timestamp,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false
                 WHERE COALESCE(vault_pinned_resources.updated_at, 0) < EXCLUDED.updated_at"
            )
            .bind(id)
            .bind(email)
            .bind(session_id)
            .bind(account_id)
            .bind(&vault_id)
            .bind(resource_type)
            .bind(title)
            .bind(content)
            .bind(url)
            .bind(timestamp)
            .bind(updated_at)
            .execute(&self.pool)
            .await?;

        debug!(email = %email, id = %id, "Upserted pinned resource via WebSocket");
        let (session_id, account_id, resource_type, title, content, url, timestamp, updated_at):
            (Option<String>, Option<String>, String, String, String, Option<String>, i64, i64) =
            sqlx::query_as(
                "SELECT session_id, account_id, resource_type, title, content, url, timestamp, updated_at
                 FROM vault_pinned_resources WHERE id = $1 AND vault_id = $2",
            )
            .bind(id)
            .bind(&vault_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(ida_sync::PinnedResourceData {
            session_id,
            account_id,
            resource_type,
            title,
            content,
            url,
            timestamp,
            updated_at,
        })
    }

    /// Delete a single pinned resource from WebSocket mutation
    pub async fn delete_pinned_resource(
        &self,
        email: &str,
        id: &str,
        updated_at: i64,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE vault_pinned_resources SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted pinned resource via WebSocket");
        Ok(())
    }

    /// Upsert a single talk track from WebSocket mutation
    pub async fn upsert_talk_track(
        &self,
        email: &str,
        id: &str,
        title: &str,
        content: &str,
        icon: Option<&str>,
        sort_order: i32,
        vault_id: Option<&str>,
        crdt_state: Option<&str>,
        incoming_actor: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<()> {
        let actor = incoming_actor.unwrap_or("server");
        let existing: Option<(
            String,
            String,
            Option<String>,
            i32,
            Option<String>,
            Option<Value>,
            i64,
            i64,
        )> = sqlx::query_as(
            "SELECT title, content, icon, sort_order, vault_id, crdt_state, updated_at, created_at
                 FROM vault_talk_tracks
                 WHERE id = $1 AND owner_email = $2
                 ORDER BY updated_at DESC
                 LIMIT 1",
        )
        .bind(id)
        .bind(email)
        .fetch_optional(&self.pool)
        .await?;

        let (
            final_title,
            final_content,
            final_icon,
            final_sort_order,
            final_vault_id,
            final_crdt_state,
            final_updated_at,
            final_created_at,
        ) = if let Some((
            local_title,
            local_content,
            local_icon,
            local_sort_order,
            local_vault_id,
            local_crdt_state,
            local_updated_at,
            local_created_at,
        )) = existing
        {
            let local_state_json = local_crdt_state.map(|value| value.to_string());

            let mut local_values = BTreeMap::new();
            local_values.insert("title".to_string(), Value::String(local_title));
            local_values.insert("content".to_string(), Value::String(local_content));
            local_values.insert(
                "icon".to_string(),
                local_icon.map(Value::String).unwrap_or(Value::Null),
            );
            local_values.insert(
                "sort_order".to_string(),
                Value::Number(serde_json::Number::from(local_sort_order)),
            );
            local_values.insert(
                "vault_id".to_string(),
                local_vault_id.map(Value::String).unwrap_or(Value::Null),
            );

            let mut incoming_values = BTreeMap::new();
            incoming_values.insert("title".to_string(), Value::String(title.to_string()));
            incoming_values.insert("content".to_string(), Value::String(content.to_string()));
            incoming_values.insert(
                "icon".to_string(),
                icon.map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );
            incoming_values.insert(
                "sort_order".to_string(),
                Value::Number(serde_json::Number::from(sort_order)),
            );
            incoming_values.insert(
                "vault_id".to_string(),
                vault_id
                    .map(|value| Value::String(value.to_string()))
                    .unwrap_or(Value::Null),
            );

            let merged = note_crdt::merge_fields(
                &local_values,
                &incoming_values,
                local_state_json.as_deref(),
                crdt_state,
                local_updated_at,
                updated_at,
                "server",
                actor,
            );

            (
                value_to_string(merged.values.get("title"), title),
                value_to_string(merged.values.get("content"), content),
                value_to_opt_string(merged.values.get("icon")),
                value_to_i32(merged.values.get("sort_order"), sort_order),
                value_to_opt_string(merged.values.get("vault_id")),
                merged.state_json,
                normalize_unix_seconds(merged.updated_at.max(updated_at).max(local_updated_at)),
                local_created_at.min(created_at),
            )
        } else {
            (
                title.to_string(),
                content.to_string(),
                icon.map(|value| value.to_string()),
                sort_order,
                vault_id.map(|value| value.to_string()),
                crdt_state.map(|value| value.to_string()).or_else(|| {
                    note_crdt::bump_fields(
                        None,
                        &["title", "content", "icon", "sort_order", "vault_id"],
                        actor,
                        updated_at,
                    )
                }),
                updated_at,
                created_at,
            )
        };

        let vault_id = final_vault_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow::anyhow!("vault_id is required for vault_talk_tracks"))?;

        {
            sqlx::query(
                "INSERT INTO vault_talk_tracks (id, owner_email, title, content, icon, sort_order, vault_id, crdt_state, created_at, updated_at, deleted)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, false)
                 ON CONFLICT (id, owner_email) DO UPDATE SET
                    owner_email = EXCLUDED.owner_email,
                    title = EXCLUDED.title,
                    content = EXCLUDED.content,
                    icon = EXCLUDED.icon,
                    sort_order = EXCLUDED.sort_order,
                    vault_id = EXCLUDED.vault_id,
                    crdt_state = EXCLUDED.crdt_state,
                    updated_at = EXCLUDED.updated_at,
                    deleted = false"
            )
            .bind(id)
            .bind(email)
            .bind(&final_title)
            .bind(&final_content)
            .bind(&final_icon)
            .bind(final_sort_order)
            .bind(vault_id)
            .bind(&final_crdt_state)
            .bind(final_created_at)
            .bind(final_updated_at)
            .execute(&self.pool)
            .await?;
        }

        debug!(email = %email, id = %id, "Upserted talk track via WebSocket");
        Ok(())
    }

    /// Delete a single talk track from WebSocket mutation
    pub async fn delete_talk_track(&self, email: &str, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_talk_tracks SET deleted = true, updated_at = $2
             WHERE id = $1 AND owner_email = $3 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .bind(email)
        .execute(&self.pool)
        .await?;

        debug!(email = %email, id = %id, "Deleted talk track via WebSocket");
        Ok(())
    }

    pub async fn delete_talk_track_any_owner(&self, id: &str, updated_at: i64) -> Result<()> {
        sqlx::query(
            "UPDATE vault_talk_tracks SET deleted = true, updated_at = $2
             WHERE id = $1 AND COALESCE(updated_at, 0) < $2",
        )
        .bind(id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    // ========================================================================
    // Web Sessions (browser cookie auth)
    // ========================================================================

    /// Create a new web session
    pub async fn create_web_session(
        &self,
        token: &str,
        email: &str,
        access_token: Option<&str>,
        refresh_token: Option<&str>,
        access_token_expires_at: Option<i64>,
        expires_at: i64,
    ) -> Result<()> {
        let now = Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO web_sessions (token, email, access_token, refresh_token, access_token_expires_at, expires_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(token)
        .bind(email)
        .bind(access_token)
        .bind(refresh_token)
        .bind(access_token_expires_at)
        .bind(expires_at)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Look up a web session by token, returning the email if valid and not expired
    pub async fn get_web_session_email(&self, token: &str) -> Result<Option<String>> {
        let now = Utc::now().timestamp();
        let row: Option<(String,)> =
            sqlx::query_as("SELECT email FROM web_sessions WHERE token = $1 AND expires_at > $2")
                .bind(token)
                .bind(now)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(email,)| email))
    }

    pub async fn get_web_session_oauth(
        &self,
        token: &str,
    ) -> Result<Option<(String, Option<String>, Option<i64>)>> {
        let now = Utc::now().timestamp();
        let row: Option<(Option<String>, Option<String>, Option<i64>)> = sqlx::query_as(
            "SELECT access_token, refresh_token, access_token_expires_at
             FROM web_sessions
             WHERE token = $1 AND expires_at > $2",
        )
        .bind(token)
        .bind(now)
        .fetch_optional(&self.pool)
        .await?;

        Ok(
            row.and_then(|(access_token, refresh_token, access_token_expires_at)| {
                access_token.map(|token| (token, refresh_token, access_token_expires_at))
            }),
        )
    }

    /// Return the freshest valid browser session token with Calendar OAuth data
    /// for background calendar reconciliation.
    pub async fn get_latest_calendar_web_session_token_for_email(
        &self,
        email: &str,
    ) -> Result<Option<String>> {
        let now = Utc::now().timestamp();
        let token: Option<String> = sqlx::query_scalar(
            "SELECT token
             FROM web_sessions
             WHERE LOWER(email) = LOWER($1)
               AND expires_at > $2
               AND access_token IS NOT NULL
             ORDER BY
               CASE WHEN refresh_token IS NULL OR TRIM(refresh_token) = '' THEN 1 ELSE 0 END ASC,
               access_token_expires_at DESC NULLS LAST,
               created_at DESC
             LIMIT 1",
        )
        .bind(email)
        .bind(now)
        .fetch_optional(&self.pool)
        .await?;

        Ok(token)
    }

    pub async fn update_web_session_oauth(
        &self,
        token: &str,
        access_token: &str,
        refresh_token: Option<&str>,
        access_token_expires_at: Option<i64>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE web_sessions
             SET access_token = $2,
                 refresh_token = COALESCE($3, refresh_token),
                 access_token_expires_at = $4
             WHERE token = $1",
        )
        .bind(token)
        .bind(access_token)
        .bind(refresh_token)
        .bind(access_token_expires_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    // ========================================================================
    // Calendar Sync Control Plane
    // ========================================================================

    pub async fn record_calendar_webhook_receipt(
        &self,
        provider: &str,
        owner_email: Option<&str>,
        calendar_id: Option<&str>,
        channel_id: Option<&str>,
        resource_id: Option<&str>,
        resource_state: Option<&str>,
        message_number: Option<&str>,
        raw_headers: &str,
        received_at: i64,
    ) -> Result<Uuid> {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO calendar_webhook_receipts (
                id, provider, owner_email, calendar_id, channel_id, resource_id,
                resource_state, message_number, raw_headers, received_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(id)
        .bind(provider)
        .bind(owner_email)
        .bind(calendar_id)
        .bind(channel_id)
        .bind(resource_id)
        .bind(resource_state)
        .bind(message_number)
        .bind(raw_headers)
        .bind(received_at)
        .execute(&self.pool)
        .await?;
        Ok(id)
    }

    pub async fn upsert_calendar_sync_state_from_watch(
        &self,
        owner_email: &str,
        provider: &str,
        calendar_id: &str,
        channel_id: &str,
        resource_id: Option<&str>,
        channel_token: Option<&str>,
        channel_expires_at: Option<i64>,
        updated_at: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO calendar_sync_state (
                owner_email, provider, calendar_id, channel_id, resource_id,
                channel_token, channel_expires_at, status, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'watching', $8, $8)
             ON CONFLICT (owner_email, provider, calendar_id) DO UPDATE SET
                channel_id = EXCLUDED.channel_id,
                resource_id = COALESCE(EXCLUDED.resource_id, calendar_sync_state.resource_id),
                channel_token = COALESCE(EXCLUDED.channel_token, calendar_sync_state.channel_token),
                channel_expires_at = EXCLUDED.channel_expires_at,
                status = 'watching',
                updated_at = EXCLUDED.updated_at",
        )
        .bind(owner_email)
        .bind(provider)
        .bind(calendar_id)
        .bind(channel_id)
        .bind(resource_id)
        .bind(channel_token)
        .bind(channel_expires_at)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn upsert_calendar_sync_state_selected_vault(
        &self,
        owner_email: &str,
        provider: &str,
        calendar_id: &str,
        vault_id: &str,
        updated_at: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO calendar_sync_state (
                owner_email, provider, calendar_id, selected_vault_id,
                status, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, 'active', $5, $5)
             ON CONFLICT (owner_email, provider, calendar_id) DO UPDATE SET
                selected_vault_id = EXCLUDED.selected_vault_id,
                updated_at = EXCLUDED.updated_at",
        )
        .bind(owner_email)
        .bind(provider)
        .bind(calendar_id)
        .bind(vault_id)
        .bind(updated_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn record_calendar_webhook_state(
        &self,
        owner_email: &str,
        provider: &str,
        calendar_id: &str,
        channel_id: Option<&str>,
        resource_id: Option<&str>,
        webhook_at: i64,
    ) -> Result<Option<String>> {
        let row: Option<(Option<String>,)> = sqlx::query_as(
            "INSERT INTO calendar_sync_state (
                owner_email, provider, calendar_id, channel_id, resource_id,
                last_webhook_at, status, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, 'webhook_received', $6, $6)
             ON CONFLICT (owner_email, provider, calendar_id) DO UPDATE SET
                channel_id = COALESCE(EXCLUDED.channel_id, calendar_sync_state.channel_id),
                resource_id = COALESCE(EXCLUDED.resource_id, calendar_sync_state.resource_id),
                last_webhook_at = EXCLUDED.last_webhook_at,
                status = 'webhook_received',
                updated_at = EXCLUDED.updated_at
             RETURNING selected_vault_id",
        )
        .bind(owner_email)
        .bind(provider)
        .bind(calendar_id)
        .bind(channel_id)
        .bind(resource_id)
        .bind(webhook_at)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.and_then(|(vault_id,)| vault_id))
    }

    pub async fn get_calendar_sync_owner_by_channel(
        &self,
        provider: &str,
        channel_id: &str,
    ) -> Result<Option<(String, String, Option<String>)>> {
        let row: Option<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT owner_email, calendar_id, selected_vault_id
             FROM calendar_sync_state
             WHERE provider = $1
               AND channel_id = $2
             ORDER BY updated_at DESC
             LIMIT 1",
        )
        .bind(provider)
        .bind(channel_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row)
    }

    pub async fn enqueue_calendar_sync_job(
        &self,
        owner_email: &str,
        provider: &str,
        calendar_id: &str,
        vault_id: Option<&str>,
        reason: &str,
        receipt_id: Option<Uuid>,
        not_before: i64,
    ) -> Result<Uuid> {
        let now = Utc::now().timestamp();
        let id = Uuid::new_v4();
        let dedupe_key = format!(
            "{}:{}:{}:{}",
            provider.trim().to_ascii_lowercase(),
            owner_email.trim().to_ascii_lowercase(),
            calendar_id.trim(),
            reason.trim().to_ascii_lowercase()
        );

        let row: (Uuid,) = sqlx::query_as(
            "INSERT INTO calendar_sync_jobs (
                id, owner_email, provider, calendar_id, vault_id, reason, state,
                dedupe_key, receipt_id, not_before, attempts, max_attempts,
                created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, 0, 5, $10, $10)
             ON CONFLICT (dedupe_key) DO UPDATE SET
                vault_id = COALESCE(EXCLUDED.vault_id, calendar_sync_jobs.vault_id),
                receipt_id = COALESCE(EXCLUDED.receipt_id, calendar_sync_jobs.receipt_id),
                not_before = LEAST(calendar_sync_jobs.not_before, EXCLUDED.not_before),
                state = CASE
                    WHEN calendar_sync_jobs.state = 'running' THEN 'running'
                    ELSE 'queued'
                END,
                rerun_requested = CASE
                    WHEN calendar_sync_jobs.state = 'running' THEN true
                    ELSE false
                END,
                attempts = CASE
                    WHEN calendar_sync_jobs.state IN ('completed', 'failed') THEN 0
                    ELSE calendar_sync_jobs.attempts
                END,
                finished_at = NULL,
                last_error = NULL,
                updated_at = EXCLUDED.updated_at
             RETURNING id",
        )
        .bind(id)
        .bind(owner_email)
        .bind(provider)
        .bind(calendar_id)
        .bind(vault_id)
        .bind(reason)
        .bind(&dedupe_key)
        .bind(receipt_id)
        .bind(not_before)
        .bind(now)
        .fetch_one(&self.pool)
        .await?;

        sqlx::query(
            "UPDATE calendar_sync_state
             SET last_enqueued_at = $4,
                 status = CASE WHEN status = 'syncing' THEN status ELSE 'queued' END,
                 updated_at = $4
             WHERE LOWER(owner_email) = LOWER($1)
               AND provider = $2
               AND calendar_id = $3",
        )
        .bind(owner_email)
        .bind(provider)
        .bind(calendar_id)
        .bind(now)
        .execute(&self.pool)
        .await
        .ok();

        Ok(row.0)
    }

    pub async fn claim_calendar_sync_job(
        &self,
        job_id: Uuid,
        now: i64,
    ) -> Result<Option<CalendarSyncJob>> {
        let row = sqlx::query(
            "UPDATE calendar_sync_jobs
             SET state = 'running',
                 attempts = attempts + 1,
                 locked_at = $2,
                 updated_at = $2
             WHERE id = $1
               AND state IN ('queued', 'failed')
               AND not_before <= $2
               AND attempts < max_attempts
             RETURNING id, owner_email, provider, calendar_id, vault_id, reason, attempts",
        )
        .bind(job_id)
        .bind(now)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|row| CalendarSyncJob {
            id: row.get("id"),
            owner_email: row.get("owner_email"),
            provider: row.get("provider"),
            calendar_id: row.get("calendar_id"),
            vault_id: row.get("vault_id"),
            reason: row.get("reason"),
            attempts: row.get("attempts"),
        }))
    }

    pub async fn finish_calendar_sync_job(
        &self,
        job_id: Uuid,
        success: bool,
        error: Option<&str>,
        finished_at: i64,
    ) -> Result<bool> {
        if success {
            let row: Option<(bool,)> = sqlx::query_as(
                "UPDATE calendar_sync_jobs
                 SET state = CASE WHEN rerun_requested THEN 'queued' ELSE 'completed' END,
                     not_before = CASE WHEN rerun_requested THEN $2 ELSE not_before END,
                     attempts = CASE WHEN rerun_requested THEN 0 ELSE attempts END,
                     finished_at = CASE WHEN rerun_requested THEN NULL ELSE $2 END,
                     locked_at = NULL,
                     last_error = NULL,
                     rerun_requested = false,
                     updated_at = $2
                 WHERE id = $1
                 RETURNING state = 'queued'",
            )
            .bind(job_id)
            .bind(finished_at)
            .fetch_optional(&self.pool)
            .await?;
            Ok(row.map(|(should_rerun,)| should_rerun).unwrap_or(false))
        } else {
            sqlx::query(
                "UPDATE calendar_sync_jobs
                 SET state = 'failed',
                     finished_at = $2,
                     locked_at = NULL,
                     last_error = $3,
                     updated_at = $2
                 WHERE id = $1",
            )
            .bind(job_id)
            .bind(finished_at)
            .bind(error)
            .execute(&self.pool)
            .await?;
            Ok(false)
        }
    }

    pub async fn finish_calendar_sync_state(
        &self,
        owner_email: &str,
        provider: &str,
        calendar_id: &str,
        success: bool,
        error: Option<&str>,
        finished_at: i64,
    ) -> Result<()> {
        if success {
            sqlx::query(
                "UPDATE calendar_sync_state
                 SET status = 'synced',
                     last_success_at = $4,
                     last_error = NULL,
                     updated_at = $4
                 WHERE LOWER(owner_email) = LOWER($1)
                   AND provider = $2
                   AND calendar_id = $3",
            )
            .bind(owner_email)
            .bind(provider)
            .bind(calendar_id)
            .bind(finished_at)
            .execute(&self.pool)
            .await?;
        } else {
            sqlx::query(
                "UPDATE calendar_sync_state
                 SET status = 'failed',
                     last_failure_at = $4,
                     last_error = $5,
                     updated_at = $4
                 WHERE LOWER(owner_email) = LOWER($1)
                   AND provider = $2
                   AND calendar_id = $3",
            )
            .bind(owner_email)
            .bind(provider)
            .bind(calendar_id)
            .bind(finished_at)
            .bind(error)
            .execute(&self.pool)
            .await?;
        }
        Ok(())
    }

    /// Delete a web session (logout)
    pub async fn delete_web_session(&self, token: &str) -> Result<()> {
        sqlx::query("DELETE FROM web_sessions WHERE token = $1")
            .bind(token)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    // ========================================================================
    // People — vault-scoped person identity
    // ========================================================================

    /// Upsert a Person record. Last-write-wins on updated_at tie.
    pub async fn upsert_person(
        &self,
        id: &str,
        vault_id: &str,
        canonical_email: &str,
        name: Option<&str>,
        title: Option<&str>,
        is_internal: bool,
        internal_user_email: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<String> {
        let (resolved_id, _) = self
            .upsert_person_if_changed(
                id,
                vault_id,
                canonical_email,
                name,
                title,
                is_internal,
                internal_user_email,
                created_at,
                updated_at,
            )
            .await?;
        Ok(resolved_id)
    }

    /// Upsert a Person and report whether the stored row materially changed.
    ///
    /// A newer timestamp by itself is not a change. This prevents periodic
    /// calendar reconciliation from turning unchanged attendees into fresh
    /// realtime mutations.
    pub async fn upsert_person_if_changed(
        &self,
        id: &str,
        vault_id: &str,
        canonical_email: &str,
        name: Option<&str>,
        title: Option<&str>,
        is_internal: bool,
        internal_user_email: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(String, bool)> {
        let email_normalized = canonical_email.trim().to_lowercase();
        let created_at = normalize_unix_seconds(created_at);
        let updated_at = normalize_unix_seconds(updated_at);
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;
        let existing: Option<(String, String, bool)> = sqlx::query_as(
            "SELECT id, canonical_email, COALESCE(person_identity->'merged_ids' @> jsonb_build_array($3::text), false) FROM vault_people WHERE vault_id = $1 AND deleted = false
             AND (lower(canonical_email) = $2 OR person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $2::text))
                  OR id = $3 OR person_identity->'merged_ids' @> jsonb_build_array($3::text))
             ORDER BY (lower(canonical_email) = $2) DESC, updated_at DESC LIMIT 1"
        ).bind(vault_id).bind(&email_normalized).bind(id).fetch_optional(&mut *tx).await?;
        let (resolved_id, primary_email, merged_reference) =
            existing.unwrap_or_else(|| (id.to_string(), email_normalized, false));
        // An old duplicate's queued payload cannot undo the fields chosen during a merge.
        let (name, title, is_internal, internal_user_email) = if merged_reference {
            (None, None, false, None)
        } else {
            (name, title, is_internal, internal_user_email)
        };
        let result = sqlx::query(
            "INSERT INTO vault_people
                (id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, deleted)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false)
             ON CONFLICT (id, vault_id) DO UPDATE SET
                canonical_email = vault_people.canonical_email,
                name = COALESCE(EXCLUDED.name, vault_people.name),
                title = COALESCE(EXCLUDED.title, vault_people.title),
                is_internal = EXCLUDED.is_internal OR vault_people.is_internal,
                internal_user_email = COALESCE(EXCLUDED.internal_user_email, vault_people.internal_user_email),
                updated_at = GREATEST(EXCLUDED.updated_at, vault_people.updated_at),
                deleted = false
             WHERE EXCLUDED.updated_at >= vault_people.updated_at
               AND (
                    COALESCE(EXCLUDED.name, vault_people.name) IS DISTINCT FROM vault_people.name
                    OR COALESCE(EXCLUDED.title, vault_people.title) IS DISTINCT FROM vault_people.title
                    OR (EXCLUDED.is_internal OR vault_people.is_internal) IS DISTINCT FROM vault_people.is_internal
                    OR COALESCE(EXCLUDED.internal_user_email, vault_people.internal_user_email) IS DISTINCT FROM vault_people.internal_user_email
                    OR vault_people.deleted
               )",
        )
        .bind(&resolved_id)
        .bind(vault_id)
        .bind(&primary_email)
        .bind(name)
        .bind(title)
        .bind(is_internal)
        .bind(internal_user_email)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((resolved_id, result.rows_affected() > 0))
    }

    /// Soft-delete a Person.
    pub async fn delete_person(&self, id: &str, vault_id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;

        sqlx::query("UPDATE vault_people SET deleted = true WHERE id = $1 AND vault_id = $2")
            .bind(id)
            .bind(vault_id)
            .execute(&mut *tx)
            .await?;

        // Soft-cascade person removal to account/session link tables.
        sqlx::query(
            "UPDATE vault_account_people
             SET deleted = true
             WHERE person_id = $1 AND vault_id = $2",
        )
        .bind(id)
        .bind(vault_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE vault_session_people
             SET deleted = true
             WHERE person_id = $1 AND vault_id = $2",
        )
        .bind(id)
        .bind(vault_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Look up a Person by normalized email within a vault (returns id).
    pub async fn get_person_id_by_email(
        &self,
        vault_id: &str,
        email: &str,
    ) -> Result<Option<String>> {
        let email_normalized = email.trim().to_lowercase();
        let row: Option<(String,)> = sqlx::query_as(
            "SELECT id
             FROM vault_people
             WHERE vault_id = $1 AND deleted = false AND (lower(canonical_email) = $2 OR person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $2::text)))
             ORDER BY updated_at DESC, created_at DESC, id ASC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(&email_normalized)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id,)| id))
    }

    /// Get vault_id for a person (for routing).
    pub async fn get_person_vault_id(&self, id: &str) -> Result<Option<String>> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT vault_id FROM vault_people WHERE id = $1 LIMIT 1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v))
    }

    // ========================================================================
    // AccountPerson — account-context person link + overrides
    // ========================================================================

    pub async fn upsert_account_person(
        &self,
        id: &str,
        vault_id: &str,
        account_id: &str,
        person_id: &str,
        override_role: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<String> {
        let (resolved_id, _) = self
            .upsert_account_person_if_changed(
                id,
                vault_id,
                account_id,
                person_id,
                override_role,
                created_at,
                updated_at,
            )
            .await?;
        Ok(resolved_id)
    }

    /// Upsert an AccountPerson link and report whether its material state changed.
    pub async fn upsert_account_person_if_changed(
        &self,
        id: &str,
        vault_id: &str,
        account_id: &str,
        person_id: &str,
        override_role: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(String, bool)> {
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;
        let parent: Option<String> = sqlx::query_scalar(
            "SELECT coalesce(merged_into,id) FROM vault_accounts WHERE vault_id=$1 AND id=$2
             AND ida_is_live_account_ref(vault_accounts) FOR KEY SHARE",
        )
        .bind(vault_id)
        .bind(account_id)
        .fetch_optional(&mut *tx)
        .await?;
        let account_id = parent.as_deref().ok_or_else(|| {
            anyhow::anyhow!(
                "Cannot upsert account_person: account {} not found in vault {}",
                account_id,
                vault_id
            )
        })?;
        let resolved_person_id: String = sqlx::query_scalar("SELECT id FROM vault_people WHERE vault_id = $1 AND deleted = false AND (id = $2 OR person_identity->'merged_ids' @> jsonb_build_array($2::text)) ORDER BY (id = $2) DESC LIMIT 1")
            .bind(vault_id).bind(person_id).fetch_optional(&mut *tx).await?.unwrap_or_else(|| person_id.to_string());
        if resolved_person_id != person_id {
            let existing: Option<String> = sqlx::query_scalar("SELECT id FROM vault_account_people WHERE vault_id = $1 AND account_id = $2 AND person_id = $3 AND deleted = false LIMIT 1")
                .bind(vault_id).bind(account_id).bind(&resolved_person_id).fetch_optional(&mut *tx).await?;
            if let Some(existing) = existing {
                return Ok((existing, false));
            }
        }
        let person_id = resolved_person_id.as_str();
        let created_at = normalize_unix_seconds(created_at);
        let updated_at = normalize_unix_seconds(updated_at);
        let person_exists: Option<(String,)> = sqlx::query_as(
            "SELECT id FROM vault_people
             WHERE id = $1 AND vault_id = $2 AND deleted = false
             LIMIT 1",
        )
        .bind(person_id)
        .bind(vault_id)
        .fetch_optional(&mut *tx)
        .await?;

        if person_exists.is_none() {
            return Err(anyhow::anyhow!(
                "Cannot upsert account_person: person {} not found in vault {}",
                person_id,
                vault_id
            ));
        }

        let resolved_id: String = sqlx::query_scalar(
            "SELECT id
             FROM vault_account_people
             WHERE vault_id = $1 AND account_id = $2 AND person_id = $3
             ORDER BY deleted ASC, updated_at DESC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(account_id)
        .bind(person_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or_else(|| id.to_string());

        let result = sqlx::query(
            "INSERT INTO vault_account_people
                (id, vault_id, account_id, person_id, override_role, created_at, updated_at, deleted)
             VALUES ($1,$2,$3,$4,$5,$6,$7,false)
             ON CONFLICT (id, vault_id) DO UPDATE SET
                override_role = EXCLUDED.override_role,
                updated_at = GREATEST(EXCLUDED.updated_at, vault_account_people.updated_at),
                deleted = false
             WHERE EXCLUDED.updated_at >= vault_account_people.updated_at
               AND (
                    EXCLUDED.override_role IS DISTINCT FROM vault_account_people.override_role
                    OR vault_account_people.deleted
               )",
        )
        .bind(&resolved_id)
        .bind(vault_id)
        .bind(account_id)
        .bind(person_id)
        .bind(override_role)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((resolved_id, result.rows_affected() > 0))
    }

    pub async fn delete_account_person(&self, id: &str, vault_id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;
        sqlx::query(
            "UPDATE vault_account_people SET deleted = true WHERE id = $1 AND vault_id = $2",
        )
        .bind(id)
        .bind(vault_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn get_account_person_vault_id(&self, id: &str) -> Result<Option<String>> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT vault_id FROM vault_account_people WHERE id = $1 LIMIT 1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v))
    }

    pub async fn get_account_person_by_id(
        &self,
        id: &str,
    ) -> Result<Option<(String, String, String, String, Option<String>, i64, i64)>> {
        let row = sqlx::query_as::<_, (String, String, String, String, Option<String>, i64, i64)>(
            "SELECT id, vault_id, account_id, person_id, override_role, created_at, updated_at
             FROM vault_account_people
             WHERE id = $1 AND deleted = false
             LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    // ========================================================================
    // SessionPerson — session participant snapshot
    // ========================================================================

    pub async fn upsert_session_person(
        &self,
        id: &str,
        vault_id: &str,
        session_id: &str,
        person_id: &str,
        response_status: Option<&str>,
        is_self: bool,
        attendees_omitted: bool,
        source_event_id: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<String> {
        let (resolved_id, _) = self
            .upsert_session_person_if_changed(
                id,
                vault_id,
                session_id,
                person_id,
                response_status,
                is_self,
                attendees_omitted,
                source_event_id,
                created_at,
                updated_at,
            )
            .await?;
        Ok(resolved_id)
    }

    /// Upsert a SessionPerson link and report whether its material state changed.
    pub async fn upsert_session_person_if_changed(
        &self,
        id: &str,
        vault_id: &str,
        session_id: &str,
        person_id: &str,
        response_status: Option<&str>,
        is_self: bool,
        attendees_omitted: bool,
        source_event_id: Option<&str>,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(String, bool)> {
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;
        let resolved_person_id: String = sqlx::query_scalar("SELECT id FROM vault_people WHERE vault_id = $1 AND deleted = false AND (id = $2 OR person_identity->'merged_ids' @> jsonb_build_array($2::text)) ORDER BY (id = $2) DESC LIMIT 1")
            .bind(vault_id).bind(person_id).fetch_optional(&mut *tx).await?.unwrap_or_else(|| person_id.to_string());
        if resolved_person_id != person_id {
            let existing: Option<String> = sqlx::query_scalar("SELECT id FROM vault_session_people WHERE vault_id = $1 AND session_id = $2 AND person_id = $3 AND deleted = false LIMIT 1")
                .bind(vault_id).bind(session_id).bind(&resolved_person_id).fetch_optional(&mut *tx).await?;
            if let Some(existing) = existing {
                return Ok((existing, false));
            }
        }
        let person_id = resolved_person_id.as_str();
        let created_at = normalize_unix_seconds(created_at);
        let updated_at = normalize_unix_seconds(updated_at);
        let session_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(
               SELECT 1 FROM vault_sessions
               WHERE id = $1 AND vault_id = $2 AND deleted = false
             )",
        )
        .bind(session_id)
        .bind(vault_id)
        .fetch_one(&mut *tx)
        .await?;
        if !session_exists {
            warn!(
                session_person_id = %id,
                session_id = %session_id,
                person_id = %person_id,
                vault_id = %vault_id,
                "Skipping session_person upsert because referenced session was not found in workspace"
            );
            return Ok((id.to_string(), false));
        }
        let person_exists: Option<(String,)> = sqlx::query_as(
            "SELECT id FROM vault_people
             WHERE id = $1 AND vault_id = $2 AND deleted = false
             LIMIT 1",
        )
        .bind(person_id)
        .bind(vault_id)
        .fetch_optional(&mut *tx)
        .await?;

        if person_exists.is_none() {
            warn!(
                session_person_id = %id,
                session_id = %session_id,
                person_id = %person_id,
                vault_id = %vault_id,
                "Skipping session_person upsert because referenced person was not found"
            );
            return Ok((id.to_string(), false));
        }

        let resolved_id: String = sqlx::query_scalar(
            "SELECT id
             FROM vault_session_people
             WHERE vault_id = $1 AND session_id = $2 AND person_id = $3
             ORDER BY deleted ASC, updated_at DESC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(session_id)
        .bind(person_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or_else(|| id.to_string());

        let result = sqlx::query(
            "INSERT INTO vault_session_people
                (id, vault_id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at, deleted)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false)
             ON CONFLICT (id, vault_id) DO UPDATE SET
                response_status = EXCLUDED.response_status,
                is_self = EXCLUDED.is_self,
                attendees_omitted = EXCLUDED.attendees_omitted,
                source_event_id = COALESCE(EXCLUDED.source_event_id, vault_session_people.source_event_id),
                updated_at = GREATEST(EXCLUDED.updated_at, vault_session_people.updated_at),
                deleted = false
             WHERE EXCLUDED.updated_at >= vault_session_people.updated_at
               AND (
                    EXCLUDED.response_status IS DISTINCT FROM vault_session_people.response_status
                    OR EXCLUDED.is_self IS DISTINCT FROM vault_session_people.is_self
                    OR EXCLUDED.attendees_omitted IS DISTINCT FROM vault_session_people.attendees_omitted
                    OR COALESCE(EXCLUDED.source_event_id, vault_session_people.source_event_id) IS DISTINCT FROM vault_session_people.source_event_id
                    OR vault_session_people.deleted
               )",
        )
        .bind(&resolved_id)
        .bind(vault_id)
        .bind(session_id)
        .bind(person_id)
        .bind(response_status)
        .bind(is_self)
        .bind(attendees_omitted)
        .bind(source_event_id)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((resolved_id, result.rows_affected() > 0))
    }

    pub async fn delete_session_person(&self, id: &str, vault_id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        crate::people::lock_people(&mut tx, vault_id).await?;
        sqlx::query(
            "UPDATE vault_session_people SET deleted = true WHERE id = $1 AND vault_id = $2",
        )
        .bind(id)
        .bind(vault_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn get_session_person_vault_id(&self, id: &str) -> Result<Option<String>> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT vault_id FROM vault_session_people WHERE id = $1 LIMIT 1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v))
    }

    pub async fn get_session_person_by_id(
        &self,
        id: &str,
    ) -> Result<
        Option<(
            String,
            String,
            String,
            String,
            Option<String>,
            bool,
            bool,
            Option<String>,
            i64,
            i64,
        )>,
    > {
        let row = sqlx::query_as::<_, (String, String, String, String, Option<String>, bool, bool, Option<String>, i64, i64)>(
            "SELECT id, vault_id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at
             FROM vault_session_people
             WHERE id = $1 AND deleted = false
             LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    pub async fn get_person_by_email(
        &self,
        vault_id: &str,
        canonical_email: &str,
    ) -> Result<
        Option<(
            String,
            String,
            Option<String>,
            Option<String>,
            bool,
            Option<String>,
            i64,
            i64,
        )>,
    > {
        let email_normalized = canonical_email.trim().to_lowercase();
        let row = sqlx::query_as::<_, (String, String, Option<String>, Option<String>, bool, Option<String>, i64, i64)>(
            "SELECT id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at
             FROM vault_people
             WHERE vault_id = $1 AND deleted = false AND (lower(canonical_email) = $2 OR person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $2::text)))
             ORDER BY updated_at DESC, created_at DESC, id ASC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(email_normalized)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }
}

#[cfg(test)]
mod pinned_resource_tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires IDA_TEST_DATABASE_URL pointing to a local test database"]
    async fn legacy_pinned_resource_update_preserves_stored_scope() {
        let url = std::env::var("IDA_TEST_DATABASE_URL").expect("test database URL");
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        // Temporary tables keep this test independent of application migrations
        // and prevent it from touching persisted data in the test database.
        sqlx::raw_sql(
            "CREATE TEMP TABLE vault_pinned_resources (
                id TEXT, owner_email TEXT, session_id TEXT, account_id TEXT, vault_id TEXT,
                resource_type TEXT, title TEXT, content TEXT, url TEXT,
                timestamp BIGINT, updated_at BIGINT, deleted BOOLEAN);
             CREATE UNIQUE INDEX ON vault_pinned_resources (id, vault_id) WHERE vault_id IS NOT NULL;
             CREATE TEMP TABLE vault_sessions (id TEXT, vault_id TEXT, updated_at BIGINT, deleted BOOLEAN);
             CREATE TEMP TABLE vault_accounts (id TEXT, vault_id TEXT, updated_at BIGINT, deleted BOOLEAN);"
        ).execute(&pool).await.unwrap();
        let db = CloudDB { pool };
        for (id, session, account) in [
            ("session-pin", Some("session"), None),
            ("account-pin", None, Some("account")),
            ("both-pin", Some("session"), Some("account")),
        ] {
            sqlx::query("INSERT INTO vault_pinned_resources
                VALUES ($1, 'owner@example.com', $2, $3, 'vault', 'source', 'Old', 'body', 'https://example.com', 100, 100, false)")
                .bind(id).bind(session).bind(account).execute(db.get_pool()).await.unwrap();
            let canonical = db
                .upsert_pinned_resource(
                    "owner@example.com",
                    id,
                    None,
                    None,
                    "source",
                    "Renamed",
                    "body",
                    Some("https://example.com"),
                    100,
                    200,
                )
                .await
                .unwrap();
            assert_eq!(canonical.session_id.as_deref(), session);
            assert_eq!(canonical.account_id.as_deref(), account);
            assert_eq!(canonical.title, "Renamed");
            let row: (String, Option<String>, Option<String>, String, i64) = sqlx::query_as(
                "SELECT vault_id, session_id, account_id, title, updated_at FROM vault_pinned_resources WHERE id = $1")
                .bind(id).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(
                row,
                (
                    "vault".into(),
                    session.map(str::to_owned),
                    account.map(str::to_owned),
                    "Renamed".into(),
                    200
                )
            );
            // Older retries must not overwrite or broadcast stale content.
            let canonical = db
                .upsert_pinned_resource(
                    "owner@example.com",
                    id,
                    None,
                    None,
                    "source",
                    "Stale",
                    "",
                    None,
                    100,
                    150,
                )
                .await
                .unwrap();
            assert_eq!(canonical.title, "Renamed");
            assert_eq!(canonical.content, "body");
            assert_eq!(canonical.updated_at, 200);
            assert_eq!(canonical.session_id.as_deref(), session);
            assert_eq!(canonical.account_id.as_deref(), account);
            let title: String =
                sqlx::query_scalar("SELECT title FROM vault_pinned_resources WHERE id = $1")
                    .bind(id)
                    .fetch_one(db.get_pool())
                    .await
                    .unwrap();
            assert_eq!(title, "Renamed");
        }
        let error = db
            .upsert_pinned_resource(
                "owner@example.com",
                "unknown",
                None,
                None,
                "source",
                "Unscoped",
                "",
                None,
                100,
                200,
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("vault_id is required"));
        db.get_pool().close().await;
    }
}
