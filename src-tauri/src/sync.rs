//! Vault-Centric Cloud Sync
//!
//! This module implements cloud synchronization for Ida's knowledge base.
//! The sync model is vault-centric:
//!
//! - Each vault can optionally sync to the cloud
//! - Vaults are identified by their unique `vault_id`
//! - Personal vaults sync without org association (scoped by user email)
//! - Shared vaults are associated with an organization for team access
//!
//! ## API Endpoints
//! - `GET  /api/sync/vaults`          - List vaults user can access
//! - `GET  /api/sync/vault/:id`       - Pull chunks from vault
//! - `POST /api/sync/vault/:id`       - Push chunks to vault
//! - `POST /api/sync/vault/:id/check` - Check which chunks need upload (delta sync)
//! - `DELETE /api/sync/vault/:id/source/:source_id` - Delete source

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tracing::{debug, info, warn};

use crate::docs::DocumentChunk;
use crate::oauth::{self, AuthState};
use crate::profiles;
use crate::vectordb;

// NOTE: ConnectionStatus and RealtimeState will be used once we enable skipping
// HTTP user-data sync when WebSocket is active (after server-side persistence is deployed)
// use crate::realtime::{ConnectionStatus, RealtimeState};

// ============================================================================
// Configuration
// ============================================================================

fn get_active_profile_email(handle: &tauri::AppHandle) -> Option<String> {
    crate::get_base_app_data_dir(handle)
        .and_then(|base| profiles::load_active_profile(&base))
        .map(|profile| profile.email)
}

fn normalize_org_id_for_update(org_id: Option<&str>) -> Option<String> {
    // VaultUpdate uses:
    // - None => leave unchanged
    // - Some("") => clear
    // - Some("...") => set
    match org_id {
        None => Some(String::new()),
        Some(s) if s.trim().is_empty() => Some(String::new()),
        Some(s) => Some(s.to_string()),
    }
}

fn should_update_vault_from_cloud(local_updated_at: i64, cloud_last_modified: i64) -> bool {
    cloud_last_modified > local_updated_at
}

fn reconcile_local_vault_metadata_from_cloud(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    cloud_vaults: &[CloudVaultInfo],
) {
    if cloud_vaults.is_empty() {
        return;
    }

    let Ok(manager_guard) = state.vault_manager.lock() else {
        return;
    };
    let Some(manager) = manager_guard.as_ref() else {
        return;
    };

    let local_vaults = manager.list_vaults().unwrap_or_default();
    let mut local_by_id: HashMap<String, (String, Option<String>, i64)> = HashMap::new();
    for v in local_vaults {
        local_by_id.insert(v.id.clone(), (v.name, v.org_id, v.updated_at));
    }

    let mut changed_any = false;

    for cloud in cloud_vaults {
        let Some((local_name, local_org_id, local_updated_at)) =
            local_by_id.get(&cloud.vault_id).cloned()
        else {
            continue;
        };

        if !should_update_vault_from_cloud(local_updated_at, cloud.last_modified) {
            continue;
        }

        let name_update = if cloud.name != local_name {
            Some(cloud.name.clone())
        } else {
            None
        };

        let org_update = if cloud.org_id != local_org_id {
            // VaultUpdate uses Some("") to clear.
            normalize_org_id_for_update(cloud.org_id.as_deref())
        } else {
            None
        };

        if name_update.is_none() && org_update.is_none() {
            continue;
        }

        let updates = crate::vaults::VaultUpdate {
            name: name_update,
            org_id: org_update,
            ..Default::default()
        };

        if manager.update_vault(&cloud.vault_id, updates).is_ok() {
            changed_any = true;
        }
    }

    if changed_any {
        crate::sync_events::emit_unit_event_all_windows(handle, "vaults-updated");
    }
}

/// Cloud sync configuration
#[derive(Debug, Clone)]
pub struct SyncConfig {
    pub server_url: String,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            // Use IDA_SERVER_URL (embedded at build time) or fallback to PROXY_URL
            server_url: std::env::var("IDA_SERVER_URL")
                .ok()
                .or_else(|| option_env!("IDA_SERVER_URL").map(|s| s.to_string()))
                .or_else(|| option_env!("PROXY_URL").map(|s| s.to_string()))
                .unwrap_or_else(|| "http://localhost:3000".to_string()),
        }
    }
}

// ============================================================================
// Data Types
// ============================================================================

pub use ida_shared::types::{CloudVaultInfo, DeletedVaultInfo};

/// Response from listing vaults
#[derive(Debug, Deserialize)]
pub struct VaultsResponse {
    pub vaults: Vec<CloudVaultInfo>,
}

#[derive(Debug, Deserialize)]
pub struct DeletedVaultsResponse {
    pub vaults: Vec<DeletedVaultInfo>,
}

fn permission_allows_write(permission: &str) -> bool {
    let normalized_permission = permission.trim().to_ascii_lowercase();
    normalized_permission == "write"
        || normalized_permission == "admin"
        || normalized_permission == "owner"
}

/// Chunk from cloud
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudChunk {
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

/// Sync response from server
#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct SyncResponse {
    pub chunks: Vec<CloudChunk>,
    pub deleted_ids: Vec<String>,
    pub server_version: i64,
    /// Total number of chunks available (for pagination)
    #[serde(default)]
    pub total_chunks: Option<i64>,
    /// Whether there are more chunks to fetch
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(dead_code)]
pub struct CloudSourceSummary {
    pub source_id: String,
    pub source_name: String,
    pub source_type: String,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub created_by: String,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct CloudSourcesResponse {
    pub sources: Vec<CloudSourceSummary>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct CloudSourceChunksResponse {
    pub chunks: Vec<CloudChunk>,
    pub total_chunks: i64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceDownloadResult {
    pub source_id: String,
    pub chunks_inserted: usize,
    pub total_chunks: i64,
}

/// Chunk data for upload
#[derive(Debug, Clone, Serialize)]
pub struct ChunkUpload {
    pub id: String,
    pub source_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: i32,
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

/// Compute SHA-256 hash of content for delta sync
pub fn compute_content_hash(content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// Request to check which chunks need upload (delta sync)
#[derive(Debug, Serialize)]
pub struct CheckChunksRequest {
    pub chunks: Vec<ChunkHashCheck>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChunkHashCheck {
    pub id: String,
    pub content_hash: String,
}

/// Response from check endpoint
#[derive(Debug, Deserialize)]
pub struct CheckChunksResponse {
    pub needs_upload: Vec<String>,
    pub already_synced: usize,
}

/// Request to push chunks
#[derive(Debug, Serialize)]
pub struct PushChunksRequest {
    pub chunks: Vec<ChunkUpload>,
}

/// Response from mutation operations
#[derive(Debug, Serialize, Deserialize)]
pub struct MutationResponse {
    #[allow(dead_code)]
    pub success: bool,
    pub message: String,
    pub server_version: i64,
    pub affected_count: usize,
}

#[derive(Debug, Serialize)]
pub struct UploadNoteImageRequest {
    pub file_name: String,
    pub content_type: String,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
pub struct UploadNoteImageResponse {
    pub url: String,
    #[allow(dead_code)]
    pub key: String,
}

#[derive(Debug, Serialize)]
pub struct ResolveNoteImageRequest {
    pub url: String,
}

#[derive(Debug, Serialize)]
pub struct DeleteNoteImagesRequest {
    pub urls: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteNoteImagesResponse {
    #[allow(dead_code)]
    pub deleted_keys: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct FetchChunksRequest {
    pub chunk_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct FetchChunksResponse {
    pub chunks: Vec<CloudChunk>,
}

// ============================================================================
// HTTP Catch-up (server_seq)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct CatchUpBatchResponse {
    pub messages: Vec<String>,
    pub last_seq: i64,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
pub struct CatchUpHeadResponse {
    pub head_seq: i64,
}

/// User info from server
#[derive(Debug, Deserialize)]
pub struct UserInfo {
    pub email: String,
    #[allow(dead_code)]
    pub name: String,
    #[allow(dead_code)]
    pub username: Option<String>,
    #[allow(dead_code)]
    pub picture: Option<String>,
    #[allow(dead_code)]
    pub org_ids: Vec<String>,
    #[allow(dead_code)]
    pub writable_orgs: Vec<String>,
}

/// Organization info from server
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationInfo {
    pub id: String,
    pub name: String,
    pub permission: String, // "admin", "write", "read"
}

impl OrganizationInfo {
    /// Check if user can write to this organization
    pub fn can_write(&self) -> bool {
        let normalized_permission = self.permission.trim().to_ascii_lowercase();
        normalized_permission == "write"
            || normalized_permission == "admin"
            || normalized_permission == "owner"
    }
}

/// Response listing organizations
#[derive(Debug, Deserialize)]
struct OrganizationsResponse {
    organizations: Vec<OrganizationInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgUser {
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub username: Option<String>,
    pub picture: Option<String>,
    pub can_read: bool,
    pub can_write: bool,
    pub can_admin: bool,
}

#[derive(Debug, Deserialize)]
struct OrgUsersResponse {
    users: Vec<OrgUser>,
}

/// Request to create an organization
#[derive(Debug, Serialize)]
struct CreateOrganizationRequest {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    domain: Option<String>,
    domain_auto_write: bool,
    domain_auto_discover_vaults: bool,
}

/// Response from creating an organization
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateOrganizationResponse {
    pub id: String,
    pub name: String,
}

// ============================================================================
// User Data Sync Types
// ============================================================================

/// Account/company that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccount {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub domain: Option<String>,
    pub industry: Option<String>,
    pub stage: Option<String>,
    pub disqualified_reason: Option<String>,
    pub estimated_deal_size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people_overrides: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_properties: Option<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account note that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountNote {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Account ID this note belongs to
    pub account_id: Option<String>,
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account comment that can be synced across devices (threaded via parent_id)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountComment {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Account ID this comment belongs to
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_email: Option<String>,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Account task that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountTask {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Explicit workspace scope. Required for accountless tasks.
    #[serde(default)]
    pub vault_id: String,
    /// Account ID this task belongs to (empty for accountless tasks)
    #[serde(default)]
    pub account_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    pub status: String,
    pub completed: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignees: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Server-authored append-only audit row: one per account stage change.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountStageTransition {
    pub id: String,
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_stage: Option<String>,
    pub transitioned_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
}

/// Session/meeting that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSession {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Account ID this session belongs to (if linked)
    pub account_id: Option<String>,
    /// Vault ID this session belongs to (for vault-scoped sync)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    /// Email of the user who created this session
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_email: Option<String>,
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub created_at: i64,
    pub ended_at: Option<i64>,
    pub total_duration: Option<i64>,
    pub metadata: Option<String>,
    pub calendar_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_event_status: Option<String>,
    pub calendar_event_summary: Option<String>,
    pub calendar_event_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar_event_end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_class: Option<String>,
    pub updated_at: i64,
}

/// Session note that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSessionNote {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Session ID this note belongs to
    pub session_id: Option<String>,
    pub title: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Transcription segment that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudTranscription {
    /// Unique ID (UUID format, stable across devices)
    pub id: String,
    /// Session ID this transcription belongs to
    pub session_id: String,
    pub speaker: String,
    pub content: String,
    pub timestamp: i64,
}

/// Pinned resource that can be synced across devices
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudPinnedResource {
    /// Unique ID (stable across devices)
    pub id: String,
    /// Session ID this resource is pinned to (if any)
    pub session_id: Option<String>,
    /// Account ID this resource is pinned to (if any)
    pub account_id: Option<String>,
    pub resource_type: String,
    pub title: String,
    pub content: String,
    pub url: Option<String>,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudPerson {
    pub id: String,
    pub vault_id: String,
    pub canonical_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub is_internal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub internal_user_email: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudAccountPerson {
    pub id: String,
    pub vault_id: String,
    pub account_id: String,
    pub person_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_role: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSessionPerson {
    pub id: String,
    pub vault_id: String,
    pub session_id: String,
    pub person_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_status: Option<String>,
    #[serde(default)]
    pub is_self: bool,
    #[serde(default)]
    pub attendees_omitted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_event_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudTalkTrack {
    pub id: String,
    pub owner_email: String,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub sort_order: i32,
    pub vault_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crdt_state: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// User data sync response from server
#[derive(Debug, Clone, Deserialize)]
pub struct UserDataSync {
    #[serde(default)]
    pub account_merges: Vec<ida_sync::AccountMerge>,
    pub accounts: Vec<CloudAccount>,
    pub account_notes: Vec<CloudAccountNote>,
    #[serde(default)]
    pub account_comments: Vec<CloudAccountComment>,
    #[serde(default)]
    pub account_tasks: Vec<CloudAccountTask>,
    /// Server-authored stage-change audit rows. Append-only; pulled from server.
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
    #[serde(default)]
    pub deleted_account_ids: Vec<String>,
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
    pub server_version: i64,
}

/// Request to push user data to cloud
#[derive(Debug, Clone, Serialize)]
pub struct PushUserDataRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub accounts: Vec<CloudAccount>,
    pub account_notes: Vec<CloudAccountNote>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub account_comments: Vec<CloudAccountComment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub account_tasks: Vec<CloudAccountTask>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<CloudSession>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub session_notes: Vec<CloudSessionNote>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub transcriptions: Vec<CloudTranscription>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_resources: Vec<CloudPinnedResource>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<CloudPerson>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub account_people: Vec<CloudAccountPerson>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub session_people: Vec<CloudSessionPerson>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_account_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_note_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_comment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_task_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_session_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_session_note_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_transcription_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_pinned_resource_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_person_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_account_person_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_session_person_ids: Vec<String>,
}

/// Response from pushing user data
#[derive(Debug, Clone, Deserialize)]
pub struct UserDataPushResponse {
    #[allow(dead_code)]
    pub success: bool,
    #[serde(default)]
    pub server_version: i64,
    pub accounts_synced: usize,
    /// Exact ids durably accepted by the server. If an older server omits this
    /// field, leave rows dirty so a later sync retries instead of losing data.
    #[serde(default)]
    pub account_ids_synced: Vec<String>,
    pub notes_synced: usize,
    #[serde(default)]
    pub sessions_synced: usize,
}

// ============================================================================
// Organization Vocabulary & Acronyms Types
// ============================================================================

/// Vocabulary terms shared across an organization
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OrgVocabulary {
    /// List of custom vocabulary terms
    pub terms: Vec<String>,
    /// Last updated timestamp
    pub updated_at: i64,
}

/// Acronym entry shared across an organization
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
    /// Last updated timestamp
    pub updated_at: i64,
}

/// Combined response for org vocabulary and acronyms
#[derive(Debug, Clone, Deserialize)]
pub struct OrgTermsSync {
    pub vocabulary: OrgVocabulary,
    pub acronyms: OrgAcronyms,
}

/// Request to update org vocabulary
#[derive(Debug, Clone, Serialize)]
pub struct UpdateOrgVocabularyRequest {
    pub terms: Vec<String>,
}

/// Request to update org acronyms
#[derive(Debug, Clone, Serialize)]
pub struct UpdateOrgAcronymsRequest {
    pub entries: Vec<OrgAcronymEntry>,
}

/// Response from updating org vocabulary/acronyms
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct OrgTermsMutationResponse {
    #[allow(dead_code)]
    pub success: bool,
    #[allow(dead_code)]
    pub server_version: i64,
    #[allow(dead_code)]
    pub affected_count: usize,
}

// ============================================================================
// Cloud Sync Client
// ============================================================================

/// HTTP client for cloud sync operations
pub struct CloudSyncClient {
    http_client: reqwest::Client,
    config: SyncConfig,
}

impl CloudSyncClient {
    pub fn new(config: SyncConfig) -> Self {
        let http_client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .expect("Failed to create HTTP client");

        Self {
            http_client,
            config,
        }
    }

    /// Get a valid access token
    pub async fn get_valid_access_token(handle: &tauri::AppHandle) -> Result<String> {
        oauth::get_valid_access_token(handle)
            .await
            .map_err(|e| anyhow::anyhow!(e))
    }

    /// List vaults the user has access to
    pub async fn list_vaults(&self, access_token: &str) -> Result<Vec<CloudVaultInfo>> {
        let url = format!("{}/api/sync/vaults", self.config.server_url);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to fetch vaults")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch vaults: {} - {}", status, text);
        }

        let resp: VaultsResponse = response.json().await.context("Failed to parse vaults")?;
        Ok(resp.vaults)
    }

    /// Resolve and audit one workspace for explicit super-admin access.
    pub async fn open_admin_workspace(
        &self,
        access_token: &str,
        workspace_id: &str,
    ) -> Result<CloudVaultInfo> {
        let encoded_workspace_id = urlencoding::encode(workspace_id);
        let url = format!(
            "{}/api/admin/workspaces/{}/open",
            self.config.server_url, encoded_workspace_id
        );

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to open admin workspace")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to open admin workspace: {} - {}", status, text);
        }

        response
            .json::<CloudVaultInfo>()
            .await
            .context("Failed to parse admin workspace")
    }

    /// List organizations the user has access to
    pub async fn list_organizations(&self, access_token: &str) -> Result<Vec<OrganizationInfo>> {
        let url = format!("{}/api/sync/orgs", self.config.server_url);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to fetch organizations")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch organizations: {} - {}", status, text);
        }

        let resp: OrganizationsResponse = response
            .json()
            .await
            .context("Failed to parse organizations")?;
        Ok(resp.organizations)
    }

    /// List users in an organization
    pub async fn list_org_users(&self, access_token: &str, org_id: &str) -> Result<Vec<OrgUser>> {
        let url = format!("{}/api/sync/org/{}/users", self.config.server_url, org_id);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to fetch org users")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch org users: {} - {}", status, text);
        }

        let resp: OrgUsersResponse = response.json().await.context("Failed to parse org users")?;
        Ok(resp.users)
    }

    /// List users in a vault (vault-scoped ACL)
    pub async fn list_vault_users(
        &self,
        access_token: &str,
        vault_id: &str,
    ) -> Result<Vec<OrgUser>> {
        let url = format!(
            "{}/api/sync/vault/{}/members",
            self.config.server_url, vault_id
        );

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to fetch vault users")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch vault users: {} - {}", status, text);
        }

        let resp: OrgUsersResponse = response
            .json()
            .await
            .context("Failed to parse vault users")?;
        Ok(resp.users)
    }

    /// Create a new organization
    pub async fn create_organization(
        &self,
        access_token: &str,
        id: &str,
        name: &str,
        domain: Option<String>,
        domain_auto_write: bool,
        domain_auto_discover_vaults: bool,
    ) -> Result<CreateOrganizationResponse> {
        let url = format!("{}/api/admin/orgs", self.config.server_url);

        let request = CreateOrganizationRequest {
            id: id.to_string(),
            name: name.to_string(),
            domain,
            domain_auto_write,
            domain_auto_discover_vaults,
        };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to create organization")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to create organization: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse create organization response")
    }

    /// Pull chunks from a vault with automatic pagination
    #[allow(dead_code)]
    pub async fn pull_vault(
        &self,
        access_token: &str,
        vault_id: &str,
        since: i64,
    ) -> Result<SyncResponse> {
        const PAGE_SIZE: i64 = 500;

        let mut all_chunks = Vec::new();
        let mut all_deleted_ids = Vec::new();
        let mut seen_deleted_ids = std::collections::HashSet::new();
        let mut server_version;
        let mut offset = 0i64;
        let mut total_chunks;

        loop {
            let response = self
                .pull_vault_page(access_token, vault_id, since, PAGE_SIZE, offset)
                .await?;

            server_version = response.server_version;
            total_chunks = response.total_chunks;
            for deleted_id in response.deleted_ids {
                if seen_deleted_ids.insert(deleted_id.clone()) {
                    all_deleted_ids.push(deleted_id);
                }
            }
            let fetched_count = response.chunks.len();
            all_chunks.extend(response.chunks);

            if !response.has_more || fetched_count == 0 {
                break;
            }

            offset += fetched_count as i64;
        }

        Ok(SyncResponse {
            chunks: all_chunks,
            deleted_ids: all_deleted_ids,
            server_version,
            total_chunks,
            has_more: false, // All pages fetched
        })
    }

    pub async fn upload_note_image(
        &self,
        access_token: &str,
        vault_id: &str,
        file_name: &str,
        content_type: &str,
        data_base64: &str,
    ) -> Result<String> {
        let url = format!(
            "{}/api/sync/vault/{}/images/upload",
            self.config.server_url, vault_id
        );
        let request = UploadNoteImageRequest {
            file_name: file_name.to_string(),
            content_type: content_type.to_string(),
            data_base64: data_base64.to_string(),
        };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to upload note image")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to upload note image: {} - {}", status, text);
        }

        let resp: UploadNoteImageResponse = response
            .json()
            .await
            .context("Failed to parse note image upload response")?;

        Ok(resp.url)
    }

    pub async fn resolve_note_image(
        &self,
        access_token: &str,
        vault_id: &str,
        image_url: &str,
    ) -> Result<String> {
        let url = format!(
            "{}/api/sync/vault/{}/images/resolve",
            self.config.server_url, vault_id
        );
        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&ResolveNoteImageRequest {
                url: image_url.to_string(),
            })
            .send()
            .await
            .context("Failed to resolve note image")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to resolve note image: {} - {}", status, text);
        }

        let resp: UploadNoteImageResponse = response
            .json()
            .await
            .context("Failed to parse note image resolve response")?;
        Ok(resp.url)
    }

    pub async fn upload_pinned_resource_file(
        &self,
        access_token: &str,
        vault_id: &str,
        file_name: &str,
        content_type: &str,
        data_base64: &str,
    ) -> Result<String> {
        let url = format!(
            "{}/api/sync/vault/{}/files/upload",
            self.config.server_url, vault_id
        );
        let request = UploadNoteImageRequest {
            file_name: file_name.to_string(),
            content_type: content_type.to_string(),
            data_base64: data_base64.to_string(),
        };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to upload pinned resource file")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!(
                "Failed to upload pinned resource file: {} - {}",
                status,
                text
            );
        }

        let resp: UploadNoteImageResponse = response
            .json()
            .await
            .context("Failed to parse pinned resource file upload response")?;

        Ok(resp.url)
    }

    pub async fn delete_note_images(
        &self,
        access_token: &str,
        vault_id: &str,
        urls: &[String],
    ) -> Result<()> {
        if urls.is_empty() {
            return Ok(());
        }

        let url = format!(
            "{}/api/sync/vault/{}/images/delete",
            self.config.server_url, vault_id
        );
        let request = DeleteNoteImagesRequest {
            urls: urls.to_vec(),
        };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to delete note images")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to delete note images: {} - {}", status, text);
        }

        let _resp: DeleteNoteImagesResponse = response
            .json()
            .await
            .context("Failed to parse note image delete response")?;

        Ok(())
    }

    /// Pull a single page of chunks from a vault
    async fn pull_vault_page(
        &self,
        access_token: &str,
        vault_id: &str,
        since: i64,
        limit: i64,
        offset: i64,
    ) -> Result<SyncResponse> {
        let url = format!("{}/api/sync/vault/{}", self.config.server_url, vault_id);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .query(&[
                ("since", since.to_string()),
                ("limit", limit.to_string()),
                ("offset", offset.to_string()),
            ])
            .send()
            .await
            .context("Failed to pull vault")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to pull vault: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse sync response")
    }

    /// Check which chunks need to be uploaded (delta sync)
    pub async fn check_chunks_need_upload(
        &self,
        access_token: &str,
        vault_id: &str,
        chunks: &[ChunkHashCheck],
    ) -> Result<CheckChunksResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/check",
            self.config.server_url, vault_id
        );

        let request = CheckChunksRequest {
            chunks: chunks.to_vec(),
        };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to check chunks")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to check chunks: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse check response")
    }

    /// Push chunks to a vault with batching
    #[allow(dead_code)]
    pub async fn push_vault(
        &self,
        access_token: &str,
        vault_id: &str,
        chunks: Vec<ChunkUpload>,
    ) -> Result<MutationResponse> {
        const BATCH_SIZE: usize = 1000;

        if chunks.is_empty() {
            return Ok(MutationResponse {
                success: true,
                message: "No chunks to push".to_string(),
                server_version: 0,
                affected_count: 0,
            });
        }

        let _total = chunks.len();
        let mut total_affected = 0;
        let mut last_version = 0;

        for batch in chunks.chunks(BATCH_SIZE) {
            let response = self
                .push_vault_batch(access_token, vault_id, batch.to_vec())
                .await?;
            total_affected += response.affected_count;
            last_version = response.server_version;
        }

        Ok(MutationResponse {
            success: true,
            message: format!("Pushed {} chunks", total_affected),
            server_version: last_version,
            affected_count: total_affected,
        })
    }

    /// Push a single batch of chunks
    async fn push_vault_batch(
        &self,
        access_token: &str,
        vault_id: &str,
        chunks: Vec<ChunkUpload>,
    ) -> Result<MutationResponse> {
        let url = format!("{}/api/sync/vault/{}", self.config.server_url, vault_id);

        let request = PushChunksRequest { chunks };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to push vault")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to push vault: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Push chunks with progress callback
    pub async fn push_vault_with_progress<F>(
        &self,
        access_token: &str,
        vault_id: &str,
        chunks: Vec<ChunkUpload>,
        on_progress: F,
    ) -> Result<MutationResponse>
    where
        F: Fn(usize, usize),
    {
        // 250 chunks per request for smoother progress updates
        // Progress will show: 250, 500, 750, 1000, etc.
        const BATCH_SIZE: usize = 250;

        if chunks.is_empty() {
            return Ok(MutationResponse {
                success: true,
                message: "No chunks to push".to_string(),
                server_version: 0,
                affected_count: 0,
            });
        }

        let total = chunks.len();
        let mut total_affected = 0;
        let mut last_version = 0;
        let mut uploaded = 0;

        for batch in chunks.chunks(BATCH_SIZE) {
            let response = self
                .push_vault_batch(access_token, vault_id, batch.to_vec())
                .await?;
            total_affected += response.affected_count;
            last_version = response.server_version;
            uploaded += batch.len();
            on_progress(uploaded, total);
        }

        Ok(MutationResponse {
            success: true,
            message: format!("Pushed {} chunks", total_affected),
            server_version: last_version,
            affected_count: total_affected,
        })
    }

    /// Delete a source from a vault
    pub async fn delete_vault_source(
        &self,
        access_token: &str,
        vault_id: &str,
        source_id: &str,
    ) -> Result<MutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/source/{}",
            self.config.server_url, vault_id, source_id
        );

        let response = self
            .http_client
            .delete(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to delete source")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to delete source: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Update source metadata (name) in the cloud
    /// This enables bidirectional sync - local name changes propagate to cloud
    pub async fn update_source_metadata(
        &self,
        access_token: &str,
        vault_id: &str,
        source_id: &str,
        name: &str,
    ) -> Result<MutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/source/{}",
            self.config.server_url, vault_id, source_id
        );

        let body = serde_json::json!({
            "name": name,
        });

        let response = self
            .http_client
            .put(&url)
            .bearer_auth(access_token)
            .json(&body)
            .send()
            .await
            .context("Failed to update source metadata")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to update source metadata: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Get user info
    pub async fn get_user_info(&self, access_token: &str) -> Result<UserInfo> {
        let url = format!("{}/api/sync/me", self.config.server_url);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to fetch user")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch user: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse user")
    }

    /// Register a vault in the cloud (creates or updates)
    pub async fn register_vault(
        &self,
        access_token: &str,
        vault_id: &str,
        name: &str,
        slug: Option<&str>,
        logo_url: Option<&str>,
        org_id: Option<&str>,
        fiscal_year_config: Option<&crate::vaults::FiscalYearConfig>,
        account_stages: Option<&[crate::vaults::StageConfig]>,
        calendar_domain_rules: Option<&crate::vaults::CalendarDomainRules>,
    ) -> Result<CloudVaultInfo> {
        let url = format!(
            "{}/api/sync/vault/{}/register",
            self.config.server_url, vault_id
        );

        let body = serde_json::json!({
            "name": name,
            "slug": slug,
            "org_id": org_id,
            "logo_url": logo_url,
            "fiscal_year_config": fiscal_year_config,
            "account_stages": account_stages,
            "calendar_domain_rules": calendar_domain_rules,
        });

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&body)
            .send()
            .await
            .context("Failed to register vault")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to register vault: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse vault info")
    }

    /// Pull user data (accounts, notes) from cloud
    pub async fn pull_user_data(&self, access_token: &str, since: i64) -> Result<UserDataSync> {
        let url = format!("{}/api/sync/user-data", self.config.server_url);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .query(&[("since", since.to_string())])
            .send()
            .await
            .context("Failed to pull user data")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to pull user data: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse user data")
    }

    /// Pull an owner-equivalent, read-only snapshot for one workspace through
    /// the separately-authorized super-admin endpoint.
    pub async fn pull_admin_workspace_data(
        &self,
        access_token: &str,
        workspace_id: &str,
        since: i64,
    ) -> Result<UserDataSync> {
        let encoded_workspace_id = urlencoding::encode(workspace_id);
        let url = format!(
            "{}/api/admin/workspaces/{}/data",
            self.config.server_url, encoded_workspace_id
        );

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .query(&[("since", since.to_string())])
            .send()
            .await
            .context("Failed to pull admin workspace data")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to pull admin workspace data: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse admin workspace data")
    }

    /// Push user data (accounts, notes) to cloud
    pub async fn push_user_data(
        &self,
        access_token: &str,
        request: &PushUserDataRequest,
    ) -> Result<UserDataPushResponse> {
        let url = format!("{}/api/sync/user-data", self.config.server_url);

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(request)
            .send()
            .await
            .context("Failed to push user data")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to push user data: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Get current head server_seq for catch-up cursors
    pub async fn catchup_head(&self, access_token: &str) -> Result<CatchUpHeadResponse> {
        let url = format!("{}/api/sync/catchup/head", self.config.server_url);
        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to get catch-up head")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to get catch-up head: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse catch-up head")
    }

    pub async fn catchup_all_page(
        &self,
        access_token: &str,
        since_seq: i64,
        limit: i64,
    ) -> Result<CatchUpBatchResponse> {
        let url = format!("{}/api/sync/catchup/all", self.config.server_url);
        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .query(&[
                ("since_seq", since_seq.to_string()),
                ("limit", limit.to_string()),
            ])
            .send()
            .await
            .context("Failed to pull catch-up (all)")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to pull catch-up (all): {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse catch-up (all)")
    }

    pub async fn fetch_vault_chunks_by_ids(
        &self,
        access_token: &str,
        vault_id: &str,
        chunk_ids: Vec<String>,
    ) -> Result<Vec<CloudChunk>> {
        if chunk_ids.is_empty() {
            return Ok(Vec::new());
        }
        let url = format!(
            "{}/api/sync/vault/{}/chunks/fetch",
            self.config.server_url, vault_id
        );
        let request = FetchChunksRequest { chunk_ids };
        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to fetch vault chunks")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to fetch vault chunks: {} - {}", status, text);
        }

        let resp: FetchChunksResponse = response
            .json()
            .await
            .context("Failed to parse fetch chunks response")?;
        Ok(resp.chunks)
    }

    #[allow(dead_code)]
    pub async fn list_vault_sources(
        &self,
        access_token: &str,
        vault_id: &str,
    ) -> Result<Vec<CloudSourceSummary>> {
        let url = format!(
            "{}/api/sync/vault/{}/sources",
            self.config.server_url, vault_id
        );

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to list vault sources")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to list vault sources: {} - {}", status, text);
        }

        let resp: CloudSourcesResponse = response
            .json()
            .await
            .context("Failed to parse vault sources response")?;
        Ok(resp.sources)
    }

    #[allow(dead_code)]
    pub async fn pull_vault_source_chunks(
        &self,
        access_token: &str,
        vault_id: &str,
        source_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<CloudSourceChunksResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/source/{}/chunks",
            self.config.server_url, vault_id, source_id
        );

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .query(&[("limit", limit.to_string()), ("offset", offset.to_string())])
            .send()
            .await
            .context("Failed to pull vault source chunks")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to pull vault source chunks: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse source chunks response")
    }

    /// Get vault vocabulary and acronyms
    pub async fn get_org_terms(&self, access_token: &str, vault_id: &str) -> Result<OrgTermsSync> {
        let url = format!(
            "{}/api/sync/vault/{}/terms",
            self.config.server_url, vault_id
        );

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to get org terms")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to get org terms: {} - {}", status, text);
        }

        response
            .json()
            .await
            .context("Failed to parse org terms response")
    }

    /// Update vault vocabulary
    pub async fn update_org_vocabulary(
        &self,
        access_token: &str,
        vault_id: &str,
        terms: Vec<String>,
    ) -> Result<OrgTermsMutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/vocabulary",
            self.config.server_url, vault_id
        );

        let request = UpdateOrgVocabularyRequest { terms };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to update org vocabulary")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to update org vocabulary: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Update vault acronyms
    pub async fn update_org_acronyms(
        &self,
        access_token: &str,
        vault_id: &str,
        entries: Vec<OrgAcronymEntry>,
    ) -> Result<OrgTermsMutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/acronyms",
            self.config.server_url, vault_id
        );

        let request = UpdateOrgAcronymsRequest { entries };

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&request)
            .send()
            .await
            .context("Failed to update org acronyms")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to update org acronyms: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// List deleted vaults (trash) that the user can restore
    pub async fn list_deleted_vaults(&self, access_token: &str) -> Result<Vec<DeletedVaultInfo>> {
        let url = format!("{}/api/sync/vaults/deleted", self.config.server_url);

        let response = self
            .http_client
            .get(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to list deleted vaults")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to list deleted vaults: {} - {}", status, text);
        }

        let body: DeletedVaultsResponse = response
            .json()
            .await
            .context("Failed to parse deleted vaults response")?;
        Ok(body.vaults)
    }

    /// Soft-delete a vault (server-authoritative tombstone; 60-day retention)
    pub async fn soft_delete_vault(
        &self,
        access_token: &str,
        vault_id: &str,
        reason: Option<&str>,
    ) -> Result<MutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/delete",
            self.config.server_url, vault_id
        );

        let body = serde_json::json!({
            "reason": reason,
        });

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .json(&body)
            .send()
            .await
            .context("Failed to soft-delete vault")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to delete vault: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }

    /// Restore a soft-deleted vault
    pub async fn restore_vault(
        &self,
        access_token: &str,
        vault_id: &str,
    ) -> Result<MutationResponse> {
        let url = format!(
            "{}/api/sync/vault/{}/restore",
            self.config.server_url, vault_id
        );

        let response = self
            .http_client
            .post(&url)
            .bearer_auth(access_token)
            .send()
            .await
            .context("Failed to restore vault")?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            anyhow::bail!("Failed to restore vault: {} - {}", status, text);
        }

        response.json().await.context("Failed to parse response")
    }
}

// ============================================================================
// Auth Error Handling
// ============================================================================

fn is_auth_error(error: &str) -> bool {
    let normalized = error.to_lowercase();

    // Only treat explicit token/session-expiry signals as auth-expired.
    // Generic 401/"unauthorized" can come from org/vault permission issues and
    // should not force a local sign-out.
    normalized.contains("invalid_token")
        || normalized.contains("invalid grant")
        || normalized.contains("invalid_grant")
        || normalized.contains("token expired")
        || normalized.contains("session expired")
        || normalized.contains("oauth") && normalized.contains("expired")
}

fn is_auth_or_permission_error(error: &str) -> bool {
    let normalized = error.to_lowercase();
    normalized.contains("invalid_token")
        || normalized.contains("invalid grant")
        || normalized.contains("invalid_grant")
        || normalized.contains("token expired")
        || normalized.contains("session expired")
        || normalized.contains("unauthorized")
        || normalized.contains("forbidden")
        || normalized.contains(": 401")
        || normalized.contains(": 403")
}

fn handle_sync_error<T>(handle: &tauri::AppHandle, result: Result<T>) -> Result<T, String> {
    match result {
        Ok(v) => Ok(v),
        Err(e) => {
            let error_str = e.to_string();
            if is_auth_error(&error_str) {
                warn!("Sync operation failed with auth error, clearing session");
                if let Some(auth_state) = handle.try_state::<AuthState>() {
                    if let Ok(mut t) = auth_state.access_token.lock() {
                        *t = None;
                    }
                    if let Ok(mut u) = auth_state.user_info.lock() {
                        *u = None;
                    }
                    if let Ok(mut r) = auth_state.refresh_token.lock() {
                        *r = None;
                    }
                    if let Ok(mut exp) = auth_state.expires_at.lock() {
                        *exp = None;
                    }
                }
                if let Some(app_data_dir) = crate::get_base_app_data_dir(handle) {
                    let scoped_dir = profiles::resolve_active_profile_dir(&app_data_dir);
                    let _ = oauth::clear_persisted_session(&scoped_dir);
                }
                handle
                    .emit(
                        "auth-expired",
                        "Your session has expired. Please sign in again.",
                    )
                    .ok();
                Err("Session expired. Please sign in again.".to_string())
            } else {
                Err(error_str)
            }
        }
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

/// Result types for commands
#[derive(Debug, Serialize)]
pub struct SyncPullResult {
    pub chunks_pulled: usize,
    pub chunks_inserted: usize,
    pub chunks_deleted: usize,
    pub server_version: i64,
}

#[derive(Debug, Serialize)]
#[allow(dead_code)]
pub struct SyncPushResult {
    pub chunks_pushed: usize,
    pub server_version: i64,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SyncDeleteResult {
    pub chunks_deleted: usize,
    pub server_version: i64,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SyncMetadataResult {
    pub chunks_updated: usize,
    pub server_version: i64,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SyncStatus {
    pub is_authenticated: bool,
    pub cloud_vaults: Vec<CloudVaultInfo>,
    pub user_email: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultSlugResolution {
    pub status: String,
    pub vault: Option<CloudVaultInfo>,
}

/// Get sync status
#[tauri::command]
pub async fn get_sync_status(handle: tauri::AppHandle) -> Result<SyncStatus, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle).await.ok();
    let is_authenticated = access_token.is_some();

    if !is_authenticated {
        return Ok(SyncStatus {
            is_authenticated: false,
            cloud_vaults: vec![],
            user_email: None,
        });
    }

    let client = CloudSyncClient::new(SyncConfig::default());
    let token = access_token.unwrap();

    let cloud_vaults = client.list_vaults(&token).await.unwrap_or_default();

    // If the server has newer vault metadata (e.g., name changes from another device),
    // reconcile it into the local vault registry so the UI reflects it immediately.
    if let Some(state) = handle.try_state::<crate::AppState>() {
        reconcile_local_vault_metadata_from_cloud(&handle, &state, &cloud_vaults);
    }

    let user_email = client.get_user_info(&token).await.ok().map(|u| u.email);

    Ok(SyncStatus {
        is_authenticated: true,
        cloud_vaults,
        user_email,
    })
}

/// Get the configured sync server URL
#[tauri::command]
pub fn get_sync_server_url() -> String {
    SyncConfig::default().server_url
}

/// List cloud vaults
#[tauri::command]
pub async fn list_cloud_vaults(handle: tauri::AppHandle) -> Result<Vec<CloudVaultInfo>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let cloud_vaults = handle_sync_error(&handle, client.list_vaults(&access_token).await)?;

    if let Some(state) = handle.try_state::<crate::AppState>() {
        reconcile_local_vault_metadata_from_cloud(&handle, &state, &cloud_vaults);
    }

    Ok(cloud_vaults)
}

/// Resolve a vault slug and report whether it's accessible, missing, or forbidden.
#[tauri::command]
pub async fn resolve_cloud_vault_by_slug(
    handle: tauri::AppHandle,
    slug: String,
    join_by_domain: Option<bool>,
) -> Result<VaultSlugResolution, String> {
    let trimmed_slug = slug.trim();
    if trimmed_slug.is_empty() {
        return Ok(VaultSlugResolution {
            status: "error".to_string(),
            vault: None,
        });
    }

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let encoded_slug = urlencoding::encode(trimmed_slug);
    let url = format!(
        "{}/api/sync/vault/by-slug/{}",
        client.config.server_url, encoded_slug
    );

    let request = if join_by_domain.unwrap_or(false) {
        crate::ensure_admin_workspace_writes_disabled(&handle, "join a workspace by domain")?;
        client.http_client.post(format!("{url}/join"))
    } else {
        client.http_client.get(url)
    };
    let response = request
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to resolve vault slug: {}", e))?;

    let status = response.status();

    if status == reqwest::StatusCode::OK {
        let vault = response
            .json::<CloudVaultInfo>()
            .await
            .map_err(|e| format!("Failed to parse resolved vault: {}", e))?;

        if let Some(state) = handle.try_state::<crate::AppState>() {
            reconcile_local_vault_metadata_from_cloud(&handle, &state, &[vault.clone()]);
        }

        return Ok(VaultSlugResolution {
            status: "accessible".to_string(),
            vault: Some(vault),
        });
    }

    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(VaultSlugResolution {
            status: "not_found".to_string(),
            vault: None,
        });
    }

    if status == reqwest::StatusCode::FORBIDDEN {
        return Ok(VaultSlugResolution {
            status: "forbidden".to_string(),
            vault: None,
        });
    }

    Ok(VaultSlugResolution {
        status: "error".to_string(),
        vault: None,
    })
}

/// List deleted cloud vaults (trash)
#[tauri::command]
pub async fn list_deleted_cloud_vaults(
    handle: tauri::AppHandle,
) -> Result<Vec<DeletedVaultInfo>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(&handle, client.list_deleted_vaults(&access_token).await)
}

/// Restore a deleted cloud vault (server-side)
#[tauri::command]
pub async fn restore_deleted_cloud_vault(
    handle: tauri::AppHandle,
    vault_id: String,
) -> Result<MutationResponse, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client.restore_vault(&access_token, &vault_id).await,
    )
}

/// Get organizations the current user has access to
#[tauri::command]
pub async fn get_sync_organizations(
    handle: tauri::AppHandle,
) -> Result<Vec<OrganizationInfo>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(&handle, client.list_organizations(&access_token).await)
}

/// Get users in an organization
#[tauri::command]
pub async fn get_org_users(
    handle: tauri::AppHandle,
    org_id: String,
) -> Result<Vec<OrgUser>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let mut users =
        handle_sync_error(&handle, client.list_org_users(&access_token, &org_id).await)?;

    if let Some(state) = handle.try_state::<crate::AppState>() {
        if let Ok(db_guard) = state.session_db.lock() {
            if let Some(db) = db_guard.as_ref() {
                if let Ok(mutations) = db.list_org_user_name_mutations_for_org(&org_id) {
                    let mut by_email: HashMap<String, String> = HashMap::new();
                    for mutation in mutations {
                        by_email.insert(mutation.email.to_lowercase(), mutation.desired_name);
                    }

                    for user in &mut users {
                        if let Some(name) = by_email.get(&user.email.to_lowercase()) {
                            user.name = name.clone();
                        }
                    }
                }
            }
        }
    }

    Ok(users)
}

/// Get users in a workspace vault
#[tauri::command]
pub async fn get_vault_users(
    handle: tauri::AppHandle,
    vault_id: String,
) -> Result<Vec<OrgUser>, String> {
    let active_profile_email = get_active_profile_email(&handle)
        .map(|email| email.trim().to_ascii_lowercase())
        .filter(|email| !email.is_empty());

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let mut users = handle_sync_error(
        &handle,
        client.list_vault_users(&access_token, &vault_id).await,
    )?;

    if let Some(active_email) = active_profile_email {
        let has_active_member = users
            .iter()
            .any(|user| user.email.trim().eq_ignore_ascii_case(&active_email));

        if !has_active_member {
            warn!(
                vault_id = %vault_id,
                active_profile_email = %active_email,
                member_count = users.len(),
                "Blocked vault member response due to active-profile mismatch"
            );

            return Err(
                "Workspace membership mismatch detected for the active account. Please switch to the correct profile or re-authenticate."
                    .to_string(),
            );
        }
    }

    if let Some(state) = handle.try_state::<crate::AppState>() {
        if let Ok(db_guard) = state.session_db.lock() {
            if let Some(db) = db_guard.as_ref() {
                if let Ok(mutations) = db.list_org_user_name_mutations_for_org(&vault_id) {
                    let mut by_email: HashMap<String, String> = HashMap::new();
                    for mutation in mutations {
                        by_email.insert(mutation.email.to_lowercase(), mutation.desired_name);
                    }

                    for user in &mut users {
                        if let Some(name) = by_email.get(&user.email.to_lowercase()) {
                            user.name = name.clone();
                        }
                    }
                }
            }
        }
    }

    Ok(users)
}

/// Check if user can write to an organization
#[tauri::command]
pub async fn can_write_to_org(handle: tauri::AppHandle, org_id: String) -> Result<bool, String> {
    let orgs = get_sync_organizations(handle).await?;
    Ok(orgs.iter().any(|o| o.id == org_id && o.can_write()))
}

/// Create a new organization (user becomes admin)
#[tauri::command]
pub async fn create_organization(
    handle: tauri::AppHandle,
    id: String,
    name: String,
    domain: Option<String>,
    domain_auto_write: Option<bool>,
    domain_auto_discover_vaults: Option<bool>,
) -> Result<CreateOrganizationResponse, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());

    let result = client
        .create_organization(
            &access_token,
            &id,
            &name,
            domain,
            domain_auto_write.unwrap_or(false),
            domain_auto_discover_vaults.unwrap_or(true),
        )
        .await;

    info!(org_id = %id, org_name = %name, "Created new organization");

    handle_sync_error(&handle, result)
}

#[tauri::command]
pub async fn upload_note_image(
    handle: tauri::AppHandle,
    vault_id: String,
    file_name: String,
    content_type: String,
    data_base64: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client
            .upload_note_image(
                &access_token,
                &vault_id,
                &file_name,
                &content_type,
                &data_base64,
            )
            .await,
    )
}

#[tauri::command]
pub async fn resolve_note_image(
    handle: tauri::AppHandle,
    vault_id: String,
    url: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client
            .resolve_note_image(&access_token, &vault_id, &url)
            .await,
    )
}

#[tauri::command]
pub async fn upload_pinned_resource_file(
    handle: tauri::AppHandle,
    vault_id: String,
    file_name: String,
    content_type: String,
    data_base64: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client
            .upload_pinned_resource_file(
                &access_token,
                &vault_id,
                &file_name,
                &content_type,
                &data_base64,
            )
            .await,
    )
}

#[tauri::command]
pub async fn delete_pinned_resource_files(
    handle: tauri::AppHandle,
    vault_id: String,
    urls: Vec<String>,
) -> Result<(), String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client
            .delete_note_images(&access_token, &vault_id, &urls)
            .await,
    )
}

/// Internal implementation for pushing a source to cloud
pub async fn push_source_to_cloud_internal(
    handle: tauri::AppHandle,
    state: &crate::AppState,
    vault_id: String,
    source_id: String,
) -> Result<usize, String> {
    debug!(vault_id = %vault_id, source_id = %source_id, "Pushing source to cloud");

    // Get access token
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    // Get the vault info and database
    let (db, vault_name, vault_logo_url, vault_org_id) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or("Vault manager not initialized")?;

        // Get vault info for registration
        let vaults = manager.list_vaults().map_err(|e| e.to_string())?;
        let vault = vaults
            .into_iter()
            .find(|v| v.id == vault_id)
            .ok_or("Vault not found")?;

        let db = manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault: {}", e))?;

        (db, vault.name, vault.logo_url, vault.org_id)
    };

    // Register vault in cloud first (ensures we have write permission)
    let client = CloudSyncClient::new(SyncConfig::default());

    if let Ok(cloud_vaults) = client.list_vaults(&access_token).await {
        if let Some(cloud_vault) = cloud_vaults.iter().find(|v| v.vault_id == vault_id) {
            if !permission_allows_write(&cloud_vault.permission) {
                return Err(format!(
                    "No write permission for vault '{}' (permission: {})",
                    vault_name, cloud_vault.permission
                ));
            }
        }
    }

    client
        .register_vault(
            &access_token,
            &vault_id,
            &vault_name,
            None,
            vault_logo_url.as_deref(),
            vault_org_id.as_deref(),
            None,
            None,
            None,
        )
        .await
        .map_err(|e| format!("Failed to register vault: {}", e))?;

    // Get source data
    let (chunks, source) = {
        let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;

        // Get source info
        let sources = db_guard
            .get_sources()
            .map_err(|e| format!("Failed to get sources: {}", e))?;
        let source = sources
            .into_iter()
            .find(|s| s.id == source_id)
            .ok_or("Source not found")?;

        if source.is_cloud_source {
            return Err("Cannot push a cloud source back to cloud".to_string());
        }

        // Get chunks with embeddings
        let chunks = db_guard
            .get_chunks_by_source_with_embeddings(&source_id)
            .map_err(|e| format!("Failed to get chunks: {}", e))?;

        (chunks, source)
    };

    if chunks.is_empty() {
        return Ok(0);
    }

    let chunk_count = chunks.len();

    // Convert to upload format with content hashes
    let upload_chunks: Vec<ChunkUpload> = chunks
        .into_iter()
        .map(|(c, embedding)| {
            let content_hash = Some(compute_content_hash(&c.content));
            ChunkUpload {
                id: c.id,
                source_id: source_id.clone(),
                file_path: c.file_path,
                title: c.title,
                heading: c.heading,
                content: c.content,
                chunk_index: c.chunk_index as i32,
                url: c.url,
                embedding,
                source_type: Some(source.source_type.clone()),
                source_name: Some(source.name.clone()),
                source_url: source.url.clone(),
                content_hash,
            }
        })
        .collect();

    // Emit progress
    let _ = handle.emit(
        "indexing-status",
        format!("Checking for changes: {} chunks", chunk_count),
    );

    // Check which chunks need to be uploaded (delta sync)
    let hash_checks: Vec<ChunkHashCheck> = upload_chunks
        .iter()
        .map(|c| ChunkHashCheck {
            id: c.id.clone(),
            content_hash: c.content_hash.clone().unwrap_or_default(),
        })
        .collect();

    let check_result = client
        .check_chunks_need_upload(&access_token, &vault_id, &hash_checks)
        .await;

    let chunks_to_upload = match check_result {
        Ok(check_response) => {
            if check_response.needs_upload.is_empty() {
                // All chunks are already synced, but still sync metadata (name changes)
                info!(
                    vault_id = %vault_id,
                    source_id = %source_id,
                    already_synced = check_response.already_synced,
                    "All chunks already synced, syncing metadata only"
                );

                // Sync source metadata (handles name changes)
                if let Err(e) = client
                    .update_source_metadata(&access_token, &vault_id, &source_id, &source.name)
                    .await
                {
                    warn!(error = %e, "Failed to sync source metadata (non-fatal)");
                }

                let _ = handle.emit("indexing-status", "");

                // Still mark source as synced
                {
                    let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
                    db_guard
                        .update_source_synced(&source_id, true, vault_org_id.as_deref())
                        .map_err(|e| format!("Failed to update sync status: {}", e))?;
                }
                crate::sync_events::emit_unit_event_all_windows(&handle, "sources-updated");

                return Ok(0);
            }

            info!(
                vault_id = %vault_id,
                source_id = %source_id,
                needs_upload = check_response.needs_upload.len(),
                already_synced = check_response.already_synced,
                "Delta sync: uploading only changed chunks"
            );

            // Filter to only chunks that need uploading
            let needs_upload_set: std::collections::HashSet<_> =
                check_response.needs_upload.into_iter().collect();
            upload_chunks
                .into_iter()
                .filter(|c| needs_upload_set.contains(&c.id))
                .collect::<Vec<_>>()
        }
        Err(e) => {
            // If check fails, fall back to uploading all chunks
            warn!(error = %e, "Delta sync check failed, uploading all chunks");
            upload_chunks
        }
    };

    if chunks_to_upload.is_empty() {
        let _ = handle.emit("indexing-status", "");
        return Ok(0);
    }

    let upload_count = chunks_to_upload.len();

    // Emit progress
    let _ = handle.emit(
        "indexing-status",
        format!("Uploading to cloud: 0/{} chunks", upload_count),
    );

    // Push to cloud (client already created above for registration)
    let result = client
        .push_vault_with_progress(
            &access_token,
            &vault_id,
            chunks_to_upload,
            |uploaded, total| {
                let _ = handle.emit(
                    "indexing-status",
                    format!("Uploading to cloud: {}/{} chunks", uploaded, total),
                );
            },
        )
        .await;

    // Clear status
    let _ = handle.emit("indexing-status", "");

    let response = handle_sync_error(&handle, result)?;

    // Mark source as synced AND update sync version so we don't re-pull what we just pushed
    {
        let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
        db_guard
            .update_source_synced(&source_id, true, vault_org_id.as_deref())
            .map_err(|e| format!("Failed to update sync status: {}", e))?;

        // Update sync version to server's version after push
        // This prevents pulling back the chunks we just pushed
        if response.server_version > 0 {
            let _ = db_guard.set_cloud_sync_version(response.server_version);
        }
    }

    crate::sync_events::emit_unit_event_all_windows(&handle, "sources-updated");

    debug!(
        vault_id = %vault_id,
        source_id = %source_id,
        pushed = response.affected_count,
        "Source pushed to cloud"
    );

    Ok(response.affected_count)
}

/// Push a source from a vault to the cloud
#[tauri::command]
pub async fn push_source_to_cloud(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
    source_id: String,
) -> Result<usize, String> {
    info!(vault_id = %vault_id, source_id = %source_id, "Pushing source to cloud");
    push_source_to_cloud_internal(handle, state.inner(), vault_id, source_id).await
}

/// Sync source metadata (name) to the cloud
/// This enables bidirectional sync - local name changes propagate to cloud
#[tauri::command]
pub async fn sync_source_metadata_to_cloud(
    handle: tauri::AppHandle,
    vault_id: String,
    source_id: String,
    name: String,
) -> Result<SyncMetadataResult, String> {
    info!(vault_id = %vault_id, source_id = %source_id, name = %name, "Syncing source metadata to cloud");

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());

    let result = client
        .update_source_metadata(&access_token, &vault_id, &source_id, &name)
        .await;

    let response = handle_sync_error(&handle, result)?;

    info!(
        vault_id = %vault_id,
        source_id = %source_id,
        chunks_updated = response.affected_count,
        "Source metadata synced to cloud"
    );

    Ok(SyncMetadataResult {
        chunks_updated: response.affected_count,
        server_version: response.server_version,
        message: response.message,
    })
}

/// Delete a source from the cloud
#[tauri::command]
pub async fn delete_source_from_cloud(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
    source_id: String,
) -> Result<SyncDeleteResult, String> {
    info!(vault_id = %vault_id, source_id = %source_id, "Deleting source from cloud");

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());

    let result = client
        .delete_vault_source(&access_token, &vault_id, &source_id)
        .await;

    let response = handle_sync_error(&handle, result)?;

    // Update local source to mark as not synced
    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(db) = manager.get_vault_db(&vault_id) {
                if let Ok(db_guard) = db.lock() {
                    let _ = db_guard.update_source_synced(&source_id, false, None);
                }
            }
        }
    }

    crate::sync_events::emit_unit_event_all_windows(&handle, "sources-updated");

    info!(
        vault_id = %vault_id,
        source_id = %source_id,
        deleted = response.affected_count,
        "Source deleted from cloud"
    );

    Ok(SyncDeleteResult {
        chunks_deleted: response.affected_count,
        server_version: response.server_version,
        message: response.message,
    })
}

/// Internal implementation for syncing a vault from cloud
pub async fn sync_vault_from_cloud_internal(
    handle: tauri::AppHandle,
    state: &crate::AppState,
    vault_id: String,
) -> Result<SyncPullResult, String> {
    crate::ensure_admin_workspace_writes_disabled(&handle, "ordinary vault sync")?;
    info!(vault_id = %vault_id, "Syncing vault from cloud");

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    // Get vault database
    let db = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or("Vault manager not initialized")?;
        manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault: {}", e))?
    };

    let client = CloudSyncClient::new(SyncConfig::default());

    // Snapshot bootstrap for chunks only if this vault has never been synced locally.
    // Incremental replication happens via server_seq catch-up.
    //
    // Safety net: if local tables are empty but we have a non-zero sync marker,
    // force a snapshot anyway. This lets clients recover if local chunks were
    // deleted or local DB files were replaced while sync cursors remained.
    let needs_snapshot = {
        let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
        let cloud_sync_version = db_guard.get_cloud_sync_version().unwrap_or(0);
        let local_chunk_count = db_guard.count_chunks().unwrap_or(0);
        let local_source_count = db_guard.count_sources().unwrap_or(0);

        cloud_sync_version == 0 || (local_chunk_count == 0 && local_source_count == 0)
    };

    let mut inserted = 0usize;
    let mut deleted = 0usize;
    let mut server_version = 0i64;

    if needs_snapshot {
        const SNAPSHOT_PAGE_SIZE: i64 = 500;
        let mut offset = {
            let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
            db_guard.get_chunk_snapshot_offset().unwrap_or(0).max(0)
        };

        if offset > 0 {
            info!(vault_id = %vault_id, offset = offset, "Resuming vault chunk snapshot from saved offset");
        }

        loop {
            let result = client
                .pull_vault_page(&access_token, &vault_id, 0, SNAPSHOT_PAGE_SIZE, offset)
                .await;
            let response = handle_sync_error(&handle, result)?;
            let fetched_count = response.chunks.len() as i64;

            let (i, d) = store_cloud_chunks(
                &handle,
                &db,
                &vault_id,
                response.chunks,
                response.deleted_ids,
            )
            .await?;
            inserted += i;
            deleted += d;
            server_version = response.server_version;

            if !response.has_more || fetched_count == 0 {
                if let Ok(db_guard) = db.lock() {
                    let _ = db_guard.clear_chunk_snapshot_offset();
                    // Preserve legacy marker (used only to detect whether a vault has ever been snapshotted).
                    let _ = db_guard.set_cloud_sync_version(response.server_version);
                }
                break;
            }

            offset = offset.saturating_add(fetched_count);
            if let Ok(db_guard) = db.lock() {
                let _ = db_guard.set_chunk_snapshot_offset(offset);
            }
        }
    } else if let Ok(db_guard) = db.lock() {
        // Best-effort cleanup of stale snapshot resume state when a snapshot is not required.
        let _ = db_guard.clear_chunk_snapshot_offset();
    }

    // Ensure we have a durable server_seq cursor; if missing, bootstrap to head.
    let current_seq = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        session_db.get_realtime_last_server_seq().unwrap_or(0)
    };
    if current_seq == 0 {
        if let Ok(head) = client.catchup_head(&access_token).await {
            let db_guard = state
                .session_db
                .lock()
                .map_err(|e| format!("Failed to lock session db: {}", e))?;
            let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
            let _ = session_db.set_realtime_last_server_seq(head.head_seq);
        }
    }

    // Apply incremental catch-up (includes chunk change notifications + other vault-scoped messages)
    http_catchup_apply_all(&handle, state, &client, &access_token).await?;

    crate::sync_events::emit_unit_event_all_windows(&handle, "sources-updated");

    info!(
        vault_id = %vault_id,
        inserted = inserted,
        deleted = deleted,
        "Vault synced from cloud"
    );

    Ok(SyncPullResult {
        chunks_pulled: inserted + deleted,
        chunks_inserted: inserted,
        chunks_deleted: deleted,
        server_version,
    })
}

/// Sync a vault from the cloud (pull)
#[tauri::command]
pub async fn sync_vault_from_cloud(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
) -> Result<SyncPullResult, String> {
    sync_vault_from_cloud_internal(handle, state.inner(), vault_id).await
}

#[tauri::command]
pub async fn list_cloud_vault_sources(
    handle: tauri::AppHandle,
    vault_id: String,
) -> Result<Vec<CloudSourceSummary>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;
    let client = CloudSyncClient::new(SyncConfig::default());
    handle_sync_error(
        &handle,
        client.list_vault_sources(&access_token, &vault_id).await,
    )
}

#[tauri::command]
pub async fn download_vault_source_from_cloud(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
    source_id: String,
) -> Result<SourceDownloadResult, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;
    let client = CloudSyncClient::new(SyncConfig::default());

    let db = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or("Vault manager not initialized")?;
        manager
            .get_vault_db(&vault_id)
            .map_err(|e| format!("Failed to get vault db: {}", e))?
    };

    let limit = 500;
    let mut offset = 0;
    let mut total_chunks = 0;
    let mut inserted_total = 0;

    loop {
        let page = handle_sync_error(
            &handle,
            client
                .pull_vault_source_chunks(&access_token, &vault_id, &source_id, limit, offset)
                .await,
        )?;

        if offset == 0 {
            total_chunks = page.total_chunks;
        }

        if !page.chunks.is_empty() {
            let (inserted, _) =
                store_cloud_chunks(&handle, &db, &vault_id, page.chunks, Vec::new()).await?;
            inserted_total += inserted;
        }

        if !page.has_more {
            break;
        }

        offset += limit;
    }

    crate::sync_events::emit_unit_event_all_windows(&handle, "sources-updated");

    Ok(SourceDownloadResult {
        source_id,
        chunks_inserted: inserted_total,
        total_chunks,
    })
}

/// Store cloud chunks into local vault database
/// Uses original source IDs - no cloud- prefix duplication
pub(crate) async fn store_cloud_chunks(
    _handle: &tauri::AppHandle,
    db: &std::sync::Arc<std::sync::Mutex<vectordb::VectorDB>>,
    vault_id: &str,
    chunks: Vec<CloudChunk>,
    deleted_ids: Vec<String>,
) -> Result<(usize, usize), String> {
    use std::collections::HashMap;

    // Delete removed chunks
    let deleted_count = if !deleted_ids.is_empty() {
        let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;

        // Safety interlock for catastrophic delete-only pulls.
        // Default behavior: create a local safety backup and continue.
        // Optional strict mode can fail-closed for high-sensitivity environments.
        let local_chunk_count = db_guard.count_chunks().unwrap_or(0);
        let deleted_len = deleted_ids.len();
        let looks_like_mass_delete = local_chunk_count >= 1000
            && deleted_len >= 500
            && deleted_len * 100 >= local_chunk_count * 60
            && chunks.is_empty();

        let strict_mass_delete_guard = std::env::var("IDA_STRICT_MASS_DELETE_GUARD")
            .ok()
            .map(|value| {
                let normalized = value.trim().to_ascii_lowercase();
                normalized == "1" || normalized == "true" || normalized == "yes"
            })
            .unwrap_or(false);

        if looks_like_mass_delete {
            match db_guard.create_safety_backup("pre-mass-delete") {
                Ok(path) => {
                    warn!(
                        vault_id = %vault_id,
                        local_chunk_count,
                        incoming_deleted = deleted_len,
                        backup = %path.display(),
                        "Large delete wave detected during sync; created safety backup before applying"
                    );
                }
                Err(err) => {
                    warn!(
                        vault_id = %vault_id,
                        local_chunk_count,
                        incoming_deleted = deleted_len,
                        error = %err,
                        "Large delete wave detected during sync; failed to create safety backup"
                    );
                }
            }

            if strict_mass_delete_guard {
                return Err(format!(
                    "Strict mass-delete guard blocked sync delete for vault {} ({} local chunks, {} deletes).",
                    vault_id, local_chunk_count, deleted_len
                ));
            }
        }

        db_guard
            .delete_chunks_by_ids(&deleted_ids)
            .map_err(|e| format!("Failed to delete chunks: {}", e))?
    } else {
        0
    };

    if chunks.is_empty() {
        return Ok((0, deleted_count));
    }

    // Group by source
    let mut by_source: HashMap<String, Vec<CloudChunk>> = HashMap::new();
    for chunk in chunks {
        by_source
            .entry(chunk.source_id.clone())
            .or_default()
            .push(chunk);
    }

    let mut inserted_count = 0;

    for (source_id, source_chunks) in by_source {
        if source_chunks.is_empty() {
            continue;
        }

        let first = &source_chunks[0];

        // Upsert source using the ORIGINAL source_id - no prefixing
        // This ensures we don't create duplicates
        {
            let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;

            // Check if this source already exists locally (we published it)
            if let Ok(Some(existing)) = db_guard.get_source(&source_id) {
                if existing.synced_to_cloud && !existing.is_cloud_source {
                    // We own this source - just update chunks, don't recreate source
                    debug!(source_id = %source_id, "Source exists locally and is synced - updating chunks only");
                }
            } else {
                // Source doesn't exist locally - create it from cloud data
                let source_type = first.source_type.as_deref().unwrap_or("unknown");
                let source_name = first.source_name.as_deref().unwrap_or("Cloud Source");

                db_guard
                    .upsert_source_from_cloud(
                        &source_id,
                        source_type,
                        source_name,
                        first.source_url.as_deref(),
                        None, // org_id is on the vault, not individual sources
                        Some(&first.created_by),
                    )
                    .map_err(|e| format!("Failed to upsert source: {}", e))?;
            }
        }

        // Check existing chunks (skip if content unchanged)
        let existing = {
            let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
            let pairs: Vec<(String, String)> = source_chunks
                .iter()
                .map(|c| (c.id.clone(), c.content.clone()))
                .collect();
            db_guard
                .get_existing_chunk_ids_with_content(&pairs)
                .unwrap_or_default()
        };

        let to_process: Vec<&CloudChunk> = source_chunks
            .iter()
            .filter(|c| !existing.contains(&c.id))
            .collect();

        if to_process.is_empty() {
            continue;
        }

        // Separate by whether they have embeddings
        let (with_embed, without_embed): (Vec<_>, Vec<_>) =
            to_process.into_iter().partition(|c| c.embedding.is_some());

        // Insert chunks with embeddings
        if !with_embed.is_empty() {
            let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
            for chunk in &with_embed {
                let doc = DocumentChunk {
                    id: chunk.id.clone(),
                    file_path: chunk.file_path.clone(),
                    title: chunk.title.clone(),
                    heading: chunk.heading.clone(),
                    content: chunk.content.clone(),
                    chunk_index: chunk.chunk_index as usize,
                    url: chunk.url.clone(),
                    metadata: None,
                };
                let embedding = chunk.embedding.clone().unwrap();
                if db_guard
                    .upsert_cloud_chunk(&doc, &source_id, embedding)
                    .map_err(|e| format!("Failed to insert chunk: {}", e))?
                {
                    inserted_count += 1;
                }
            }
        }

        // Generate embeddings for chunks without them
        if !without_embed.is_empty() {
            let docs: Vec<DocumentChunk> = without_embed
                .iter()
                .map(|c| DocumentChunk {
                    id: c.id.clone(),
                    file_path: c.file_path.clone(),
                    title: c.title.clone(),
                    heading: c.heading.clone(),
                    content: c.content.clone(),
                    chunk_index: c.chunk_index as usize,
                    url: c.url.clone(),
                    metadata: None,
                })
                .collect();

            let texts: Vec<String> = docs
                .iter()
                .map(|c| format!("{} {} {}", c.title, c.heading, c.content))
                .collect();

            let embeddings = vectordb::generate_embeddings_batch(&texts)
                .await
                .map_err(|e| format!("Failed to generate embeddings: {}", e))?;

            let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
            for (doc, embedding) in docs.into_iter().zip(embeddings.into_iter()) {
                if db_guard
                    .upsert_cloud_chunk(&doc, &source_id, embedding)
                    .map_err(|e| format!("Failed to insert chunk: {}", e))?
                {
                    inserted_count += 1;
                }
            }
        }

        // Update source chunk count
        let db_guard = db.lock().map_err(|e| format!("Failed to lock db: {}", e))?;
        db_guard
            .update_cloud_source_count(&source_id)
            .map_err(|e| format!("Failed to update source count: {}", e))?;
    }

    Ok((inserted_count, deleted_count))
}

// ============================================================================
// Background Sync State
// ============================================================================

/// Global sync state
pub struct SyncManagerState {
    pub is_syncing: AtomicBool,
    pub is_content_syncing: AtomicBool,
    pub last_synced_at: AtomicI64,
    pub last_error: Mutex<Option<String>>,
    pub background_sync_enabled: AtomicBool,
    pub calendar_sync_enabled: AtomicBool,
    pub vault_content_sync_enabled: AtomicBool,
    pub inflight_vault_chunk_syncs: Mutex<HashSet<String>>,
}

impl Default for SyncManagerState {
    fn default() -> Self {
        Self {
            is_syncing: AtomicBool::new(false),
            is_content_syncing: AtomicBool::new(false),
            last_synced_at: AtomicI64::new(0),
            last_error: Mutex::new(None),
            background_sync_enabled: AtomicBool::new(true), // On by default for local-first sync
            calendar_sync_enabled: AtomicBool::new(
                crate::db_config::default_calendar_sync_enabled(),
            ),
            vault_content_sync_enabled: AtomicBool::new(false),
            inflight_vault_chunk_syncs: Mutex::new(HashSet::new()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncManagerStatus {
    pub is_syncing: bool,
    pub is_content_syncing: bool,
    pub last_synced_at: i64,
    pub last_error: Option<String>,
    pub background_sync_enabled: bool,
    pub calendar_sync_enabled: bool,
    pub vault_content_sync_enabled: bool,
    /// Number of vaults with sync_enabled=true or org_id set
    pub syncable_vault_count: usize,
    /// Number of sources pending upload to cloud
    pub pending_source_count: usize,
    /// Number of vault chunk hydration jobs currently running
    pub active_vault_chunk_syncs: usize,
}

/// Get sync manager status
#[tauri::command]
pub fn get_sync_manager_status(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<SyncManagerStatus, String> {
    let sync_state = handle
        .try_state::<SyncManagerState>()
        .ok_or("Sync state not initialized")?;

    // Count syncable vaults and pending sources for active workspace vaults only.
    let (syncable_vault_count, pending_source_count) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        if let Some(manager) = manager_guard.as_ref() {
            let active_vault_ids = manager
                .get_workspace_config()
                .ok()
                .map(|config| {
                    config
                        .active_vaults
                        .into_iter()
                        .map(|vault| vault.vault_id)
                        .collect::<std::collections::HashSet<_>>()
                })
                .unwrap_or_default();

            let vaults = manager
                .list_vaults()
                .unwrap_or_default()
                .into_iter()
                .filter(|vault| active_vault_ids.contains(&vault.id))
                .collect::<Vec<_>>();
            let syncable_count = vaults.len();

            // Count sources pending upload across active workspace vaults.
            let mut pending_count = 0usize;
            for vault in vaults.iter() {
                if let Ok(db) = manager.get_vault_db(&vault.id) {
                    if let Ok(db_guard) = db.lock() {
                        let sources = db_guard.get_sources().unwrap_or_default();
                        pending_count += sources
                            .iter()
                            .filter(|s| {
                                !s.is_cloud_source
                                    && !s.synced_to_cloud
                                    && s.chunk_count > 0
                                    && s.status != "indexing"
                            })
                            .count();
                    }
                }
            }

            (syncable_count, pending_count)
        } else {
            (0, 0)
        }
    };

    Ok(SyncManagerStatus {
        is_syncing: sync_state.is_syncing.load(Ordering::Relaxed),
        is_content_syncing: sync_state.is_content_syncing.load(Ordering::Relaxed),
        last_synced_at: sync_state.last_synced_at.load(Ordering::Relaxed),
        last_error: sync_state.last_error.lock().ok().and_then(|g| g.clone()),
        background_sync_enabled: sync_state.background_sync_enabled.load(Ordering::Relaxed),
        calendar_sync_enabled: sync_state.calendar_sync_enabled.load(Ordering::Relaxed),
        vault_content_sync_enabled: sync_state
            .vault_content_sync_enabled
            .load(Ordering::Relaxed),
        syncable_vault_count,
        pending_source_count,
        active_vault_chunk_syncs: sync_state
            .inflight_vault_chunk_syncs
            .lock()
            .map(|set| set.len())
            .unwrap_or(0),
    })
}

/// Set full vault content (chunks/embeddings) sync enabled/disabled
#[allow(dead_code)]
#[tauri::command]
pub fn set_vault_content_sync_enabled(
    handle: tauri::AppHandle,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    if let Some(sync_state) = handle.try_state::<SyncManagerState>() {
        sync_state
            .vault_content_sync_enabled
            .store(enabled, Ordering::Relaxed);
    } else {
        warn!(
            "Sync state not initialized while toggling vault content sync; persisting setting only"
        );
    }

    info!(enabled = enabled, "Vault content sync enabled changed");

    // Persist to workspace config
    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(mut settings) = manager.get_sync_settings() {
                settings.vault_content_sync_enabled = enabled;
                let _ = manager.update_sync_settings(settings);
            }
        }
    }

    Ok(())
}

/// Set background sync enabled/disabled
#[tauri::command]
pub fn set_background_sync_enabled(
    handle: tauri::AppHandle,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    let sync_state = handle
        .try_state::<SyncManagerState>()
        .ok_or("Sync state not initialized")?;

    sync_state
        .background_sync_enabled
        .store(enabled, Ordering::Relaxed);
    info!(enabled = enabled, "Background sync enabled changed");

    // Persist to workspace config
    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(mut settings) = manager.get_sync_settings() {
                settings.background_sync_enabled = enabled;
                let _ = manager.update_sync_settings(settings);
            }
        }
    }

    Ok(())
}

/// Set calendar event sync enabled/disabled
#[tauri::command]
pub fn set_calendar_sync_enabled(
    handle: tauri::AppHandle,
    enabled: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    let sync_state = handle
        .try_state::<SyncManagerState>()
        .ok_or("Sync state not initialized")?;

    sync_state
        .calendar_sync_enabled
        .store(enabled, Ordering::Relaxed);
    info!(enabled = enabled, "Calendar sync enabled changed");

    // Persist to workspace config
    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(mut settings) = manager.get_sync_settings() {
                settings.calendar_sync_enabled = enabled;
                settings.calendar_sync_explicitly_set = true;
                let _ = manager.update_sync_settings(settings);
            }
        }
    }

    Ok(())
}

// ============================================================================
// User Data Sync (Accounts, Notes)
// ============================================================================

/// Internal function to sync user data (accounts, notes, sessions, transcriptions, etc.) to/from cloud
async fn sync_user_data_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    client: &CloudSyncClient,
    access_token: &str,
    allow_push: bool,
) -> Result<(), String> {
    crate::ensure_admin_workspace_writes_disabled(handle, "user-data sync")?;
    if !allow_push {
        info!("Skipping user-data push: no writable cloud vault access");
        return Ok(());
    }

    info!("Syncing user data (accounts, notes, sessions, transcriptions)");

    let current_user_email = get_active_profile_email(handle);

    // Get last sync version and local data to push
    let (
        _since,
        local_accounts,
        local_account_notes,
        local_account_comments,
        local_account_tasks,
        local_sessions,
        local_session_notes,
        local_transcriptions,
        local_pinned_resources,
        local_people,
        local_account_people,
        local_session_people,
        deleted_accounts,
        deleted_notes,
        deleted_comments,
        deleted_tasks,
        deleted_sessions,
        deleted_session_notes,
        deleted_transcriptions,
        deleted_pinned_resources,
        deleted_people,
        deleted_account_people,
        deleted_session_people,
    ) = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        let since = session_db.get_user_data_sync_version().unwrap_or(0);
        debug!(since, "Using sync version for pull");
        let accounts = session_db.get_all_accounts_for_sync().unwrap_or_default();
        let account_notes = session_db
            .get_all_account_notes_for_sync()
            .unwrap_or_default();
        let account_comments = session_db
            .get_all_account_comments_for_sync()
            .unwrap_or_default();
        let account_tasks = session_db
            .get_all_account_tasks_for_sync()
            .unwrap_or_default();
        let sessions = session_db
            .get_all_sessions_for_sync(current_user_email.as_deref())
            .unwrap_or_default();
        let session_notes = session_db
            .get_all_session_notes_for_sync()
            .unwrap_or_default();
        let transcriptions = session_db
            .get_all_transcriptions_for_sync()
            .unwrap_or_default();
        let pinned_resources = session_db
            .get_all_pinned_resources_for_sync()
            .unwrap_or_default();
        let people = session_db.get_all_people_for_sync().unwrap_or_default();
        let account_people = session_db
            .get_all_account_people_for_sync()
            .unwrap_or_default();
        let session_people = session_db
            .get_all_session_people_for_sync()
            .unwrap_or_default();
        let mut required_person_ids: HashSet<String> = account_people
            .iter()
            .map(|link| link.person_id.clone())
            .collect();
        required_person_ids.extend(session_people.iter().map(|link| link.person_id.clone()));
        let existing_person_ids: HashSet<String> =
            people.iter().map(|person| person.id.clone()).collect();
        let missing_person_ids: Vec<String> = required_person_ids
            .into_iter()
            .filter(|person_id| !existing_person_ids.contains(person_id))
            .collect();
        let extra_people = session_db
            .get_people_by_ids(&missing_person_ids)
            .unwrap_or_default();
        let mut people = people;
        people.extend(extra_people);

        // Get tombstones (deleted items to sync)
        let deleted_accounts = session_db
            .get_unsynced_tombstones("account")
            .unwrap_or_default();
        let deleted_notes = session_db
            .get_unsynced_tombstones("account_note")
            .unwrap_or_default();
        let deleted_comments = session_db
            .get_unsynced_tombstones("account_comment")
            .unwrap_or_default();
        let deleted_tasks = session_db
            .get_unsynced_tombstones("account_task")
            .unwrap_or_default();
        let deleted_sessions = session_db
            .get_unsynced_tombstones("session")
            .unwrap_or_default();
        let deleted_session_notes = session_db
            .get_unsynced_tombstones("session_note")
            .unwrap_or_default();
        let deleted_transcriptions = session_db
            .get_unsynced_tombstones("transcription")
            .unwrap_or_default();
        let deleted_pinned_resources = session_db
            .get_unsynced_tombstones("pinned_resource")
            .unwrap_or_default();
        let deleted_people = session_db
            .get_unsynced_tombstones("person")
            .unwrap_or_default();
        let deleted_account_people = session_db
            .get_unsynced_tombstones("account_person")
            .unwrap_or_default();
        let deleted_session_people = session_db
            .get_unsynced_tombstones("session_person")
            .unwrap_or_default();

        (
            since,
            accounts,
            account_notes,
            account_comments,
            account_tasks,
            sessions,
            session_notes,
            transcriptions,
            pinned_resources,
            people,
            account_people,
            session_people,
            deleted_accounts,
            deleted_notes,
            deleted_comments,
            deleted_tasks,
            deleted_sessions,
            deleted_session_notes,
            deleted_transcriptions,
            deleted_pinned_resources,
            deleted_people,
            deleted_account_people,
            deleted_session_people,
        )
    };

    // PUSH: Push local data to cloud
    let has_data = !local_accounts.is_empty()
        || !local_account_notes.is_empty()
        || !local_account_comments.is_empty()
        || !local_account_tasks.is_empty()
        || !local_sessions.is_empty()
        || !local_session_notes.is_empty()
        || !local_transcriptions.is_empty()
        || !local_pinned_resources.is_empty()
        || !local_people.is_empty()
        || !local_account_people.is_empty()
        || !local_session_people.is_empty()
        || !deleted_accounts.is_empty()
        || !deleted_notes.is_empty()
        || !deleted_comments.is_empty()
        || !deleted_tasks.is_empty()
        || !deleted_sessions.is_empty()
        || !deleted_session_notes.is_empty()
        || !deleted_transcriptions.is_empty()
        || !deleted_pinned_resources.is_empty()
        || !deleted_people.is_empty()
        || !deleted_account_people.is_empty()
        || !deleted_session_people.is_empty();

    if has_data {
        debug!(
            accounts = local_accounts.len(),
            account_notes = local_account_notes.len(),
            account_comments = local_account_comments.len(),
            account_tasks = local_account_tasks.len(),
            sessions = local_sessions.len(),
            session_notes = local_session_notes.len(),
            transcriptions = local_transcriptions.len(),
            pinned_resources = local_pinned_resources.len(),
            people = local_people.len(),
            account_people = local_account_people.len(),
            session_people = local_session_people.len(),
            "Pushing user data to cloud"
        );

        // Convert to cloud format
        let cloud_accounts: Vec<CloudAccount> = local_accounts
            .iter()
            .map(|a| CloudAccount {
                id: a.id.clone(),
                name: a.name.clone(),
                slug: a.slug.clone(),
                domain: a.domain.clone(),
                industry: a.industry.clone(),
                stage: a.stage.clone(),
                disqualified_reason: a.disqualified_reason.clone(),
                estimated_deal_size: a.estimated_deal_size,
                priority: a.priority.clone(),
                people_overrides: a.people_overrides.clone(),
                custom_properties: a.custom_properties.clone(),
                assignees: a.assignees.clone(),
                vault_id: a.vault_id.clone(),
                created_at: a.created_at,
                updated_at: a.updated_at,
            })
            .collect();

        let cloud_account_notes: Vec<CloudAccountNote> = local_account_notes
            .iter()
            .map(|n| CloudAccountNote {
                id: n.id.clone(),
                account_id: Some(n.account_id.clone()),
                title: n.title.clone(),
                content: n.content.clone(),
                crdt_state: n.crdt_state.clone(),
                created_at: n.created_at,
                updated_at: n.updated_at,
            })
            .collect();

        let cloud_account_comments: Vec<CloudAccountComment> = local_account_comments
            .iter()
            .map(|c| CloudAccountComment {
                id: c.id.clone(),
                account_id: c.account_id.clone(),
                parent_id: c.parent_id.clone(),
                author_email: c.author_email.clone(),
                content: c.content.clone(),
                created_at: c.created_at,
                updated_at: c.updated_at,
            })
            .collect();

        let cloud_account_tasks: Vec<CloudAccountTask> = local_account_tasks
            .iter()
            .filter_map(|t| {
                let vault_id = t.vault_id.clone()?;
                Some(CloudAccountTask {
                    id: t.id.clone(),
                    vault_id,
                    account_id: t.account_id.clone().unwrap_or_default(),
                    title: t.title.clone(),
                    details: t.details.clone(),
                    due_date: t.due_date.clone(),
                    status: t.status.clone(),
                    completed: t.completed,
                    assignees: t.assignees.clone(),
                    crdt_state: t.crdt_state.clone(),
                    created_at: t.created_at,
                    updated_at: t.updated_at,
                })
            })
            .collect();

        let cloud_sessions: Vec<CloudSession> = local_sessions
            .iter()
            .map(|s| CloudSession {
                id: s.id.clone(),
                account_id: s.account_id.clone(),
                vault_id: s.vault_id.clone(),
                owner_email: None, // Server will set this from auth
                title: s.title.clone(),
                slug: None, // Server generates slug
                created_at: s.created_at,
                ended_at: s.ended_at,
                total_duration: s.total_duration,
                metadata: s.metadata.clone(),
                calendar_event_id: s.calendar_event_id.clone(),
                calendar_event_status: s.calendar_event_status.clone(),
                calendar_event_summary: s.calendar_event_summary.clone(),
                calendar_event_start: s.calendar_event_start.clone(),
                calendar_event_end: s.calendar_event_end.clone(),
                meeting_class: s.meeting_class.clone(),
                updated_at: s.updated_at,
            })
            .collect();

        let cloud_session_notes: Vec<CloudSessionNote> = local_session_notes
            .iter()
            .map(|n| CloudSessionNote {
                id: n.id.clone(),
                session_id: n.session_id.clone(),
                title: n.title.clone(),
                content: n.content.clone(),
                crdt_state: n.crdt_state.clone(),
                created_at: n.created_at,
                updated_at: n.updated_at,
            })
            .collect();

        let cloud_transcriptions: Vec<CloudTranscription> = local_transcriptions
            .iter()
            .map(|t| CloudTranscription {
                id: t.id.clone(),
                session_id: t.session_id.clone(),
                speaker: t.speaker.clone(),
                content: t.content.clone(),
                timestamp: t.timestamp,
            })
            .collect();

        let cloud_pinned_resources: Vec<CloudPinnedResource> = local_pinned_resources
            .iter()
            .map(|r| CloudPinnedResource {
                id: r.id.clone(),
                session_id: r.session_id.clone(),
                account_id: r.account_id.clone(),
                resource_type: r.resource_type.clone(),
                title: r.title.clone(),
                content: r.content.clone(),
                url: r.url.clone(),
                timestamp: r.timestamp,
            })
            .collect();

        let cloud_people: Vec<CloudPerson> = local_people
            .iter()
            .map(|p| CloudPerson {
                person_identity: None,
                id: p.id.clone(),
                vault_id: p.vault_id.clone(),
                canonical_email: p.canonical_email.clone(),
                name: p.name.clone(),
                title: p.title.clone(),
                is_internal: p.is_internal,
                internal_user_email: p.internal_user_email.clone(),
                created_at: p.created_at,
                updated_at: p.updated_at,
            })
            .collect();

        let cloud_account_people: Vec<CloudAccountPerson> = local_account_people
            .iter()
            .map(|link| CloudAccountPerson {
                id: link.id.clone(),
                vault_id: link.vault_id.clone(),
                account_id: link.account_id.clone(),
                person_id: link.person_id.clone(),
                override_role: link.override_role.clone(),
                created_at: link.created_at,
                updated_at: link.updated_at,
            })
            .collect();

        let cloud_session_people: Vec<CloudSessionPerson> = local_session_people
            .iter()
            .map(|link| CloudSessionPerson {
                id: link.id.clone(),
                vault_id: link.vault_id.clone(),
                session_id: link.session_id.clone(),
                person_id: link.person_id.clone(),
                response_status: link.response_status.clone(),
                is_self: link.is_self,
                attendees_omitted: link.attendees_omitted,
                source_event_id: link.source_event_id.clone(),
                created_at: link.created_at,
                updated_at: link.updated_at,
            })
            .collect();

        let push_request = PushUserDataRequest {
            device_id: crate::telemetry::TelemetryTracker::get_or_create_device_id().ok(),
            accounts: cloud_accounts,
            account_notes: cloud_account_notes,
            account_comments: cloud_account_comments,
            account_tasks: cloud_account_tasks,
            sessions: cloud_sessions,
            session_notes: cloud_session_notes,
            transcriptions: cloud_transcriptions,
            pinned_resources: cloud_pinned_resources,
            people: cloud_people,
            account_people: cloud_account_people,
            session_people: cloud_session_people,
            deleted_account_ids: deleted_accounts.clone(),
            deleted_note_ids: deleted_notes.clone(),
            deleted_comment_ids: deleted_comments.clone(),
            deleted_task_ids: deleted_tasks.clone(),
            deleted_session_ids: deleted_sessions.clone(),
            deleted_session_note_ids: deleted_session_notes.clone(),
            deleted_transcription_ids: deleted_transcriptions.clone(),
            deleted_pinned_resource_ids: deleted_pinned_resources.clone(),
            deleted_person_ids: deleted_people.clone(),
            deleted_account_person_ids: deleted_account_people.clone(),
            deleted_session_person_ids: deleted_session_people.clone(),
        };

        match client.push_user_data(access_token, &push_request).await {
            Ok(response) => {
                info!(
                    accounts = response.accounts_synced,
                    notes = response.notes_synced,
                    sessions = response.sessions_synced,
                    "Pushed user data to cloud"
                );

                // Mark tombstones as synced after successful push
                let db_guard = state
                    .session_db
                    .lock()
                    .map_err(|e| format!("Failed to lock session db: {}", e))?;
                if let Some(session_db) = db_guard.as_ref() {
                    let _ = session_db.mark_tombstones_synced("account");
                    let _ = session_db.mark_tombstones_synced("account_note");
                    let _ = session_db.mark_tombstones_synced("account_comment");
                    let _ = session_db.mark_tombstones_synced("account_task");
                    let _ = session_db.mark_tombstones_synced("session");
                    let _ = session_db.mark_tombstones_synced("session_note");
                    let _ = session_db.mark_tombstones_synced("transcription");
                    let _ = session_db.mark_tombstones_synced("pinned_resource");
                    let _ = session_db.mark_tombstones_synced("person");
                    let _ = session_db.mark_tombstones_synced("account_person");
                    let _ = session_db.mark_tombstones_synced("session_person");

                    // Mark pushed rows as synced so future pushes are incremental
                    let account_note_ids: Vec<String> =
                        local_account_notes.iter().map(|n| n.id.clone()).collect();
                    let account_comment_ids: Vec<String> = local_account_comments
                        .iter()
                        .map(|c| c.id.clone())
                        .collect();
                    let account_task_ids: Vec<String> =
                        local_account_tasks.iter().map(|t| t.id.clone()).collect();
                    let session_ids: Vec<String> =
                        local_sessions.iter().map(|s| s.id.clone()).collect();
                    let session_note_ids: Vec<String> =
                        local_session_notes.iter().map(|n| n.id.clone()).collect();
                    let transcription_ids: Vec<String> =
                        local_transcriptions.iter().map(|t| t.id.clone()).collect();
                    let pinned_ids: Vec<String> = local_pinned_resources
                        .iter()
                        .map(|r| r.id.clone())
                        .collect();
                    let people_ids: Vec<String> =
                        local_people.iter().map(|p| p.id.clone()).collect();
                    let account_people_ids: Vec<String> = local_account_people
                        .iter()
                        .map(|link| link.id.clone())
                        .collect();
                    let session_people_ids: Vec<String> = local_session_people
                        .iter()
                        .map(|link| link.id.clone())
                        .collect();

                    let _ = session_db.mark_accounts_synced(
                        &response.account_ids_synced,
                        response.server_version,
                    );
                    let _ = session_db
                        .mark_account_notes_synced(&account_note_ids, response.server_version);
                    let _ = session_db.mark_account_comments_synced(
                        &account_comment_ids,
                        response.server_version,
                    );
                    let _ = session_db
                        .mark_account_tasks_synced(&account_task_ids, response.server_version);
                    let _ = session_db.mark_sessions_synced(&session_ids, response.server_version);
                    let _ = session_db
                        .mark_session_notes_synced(&session_note_ids, response.server_version);
                    let _ = session_db
                        .mark_transcriptions_synced(&transcription_ids, response.server_version);
                    let _ = session_db
                        .mark_pinned_resources_synced(&pinned_ids, response.server_version);
                    let _ = session_db.mark_people_synced_to_updated_at(&people_ids);
                    let _ =
                        session_db.mark_account_people_synced_to_updated_at(&account_people_ids);
                    let _ =
                        session_db.mark_session_people_synced_to_updated_at(&session_people_ids);
                }
            }
            Err(e) => {
                warn!(error = %e, "Failed to push user data to cloud");
                // Continue to pull even if push fails
            }
        }
    }

    // NOTE: We intentionally do not pull via updated_at cursors here.
    // Incremental replication happens via server_seq catch-up (WebSocket when available,
    // HTTP catch-up when offline/reconnecting). Snapshot/bootstrap is handled elsewhere.

    Ok(())
}

async fn flush_realtime_queue_via_http_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    client: &CloudSyncClient,
    access_token: &str,
    allow_push: bool,
) -> Result<usize, String> {
    crate::ensure_admin_workspace_writes_disabled(handle, "queued mutation replay")?;
    if !allow_push {
        return Ok(0);
    }

    let session_db = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        db_guard
            .as_ref()
            .cloned()
            .ok_or("Session DB not initialized")?
    };

    let owner_context = get_active_profile_email(handle)
        .map(|email| email.trim().to_lowercase())
        .filter(|email| !email.is_empty())
        .ok_or("No active profile identity is available for queued mutation replay")?;
    let rows = session_db
        .list_realtime_mutations(&owner_context)
        .map_err(|e| format!("Failed to load realtime mutation queue: {}", e))?;
    if rows.is_empty() {
        return Ok(0);
    }

    const BATCH_SIZE: usize = 200;
    let device_id = crate::telemetry::TelemetryTracker::get_or_create_device_id().ok();
    let mut replayed_rows = 0usize;

    for batch in rows.chunks(BATCH_SIZE) {
        let mut request = PushUserDataRequest {
            device_id: device_id.clone(),
            accounts: Vec::new(),
            account_notes: Vec::new(),
            account_comments: Vec::new(),
            account_tasks: Vec::new(),
            sessions: Vec::new(),
            session_notes: Vec::new(),
            transcriptions: Vec::new(),
            pinned_resources: Vec::new(),
            people: Vec::new(),
            account_people: Vec::new(),
            session_people: Vec::new(),
            deleted_account_ids: Vec::new(),
            deleted_note_ids: Vec::new(),
            deleted_comment_ids: Vec::new(),
            deleted_task_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            deleted_session_note_ids: Vec::new(),
            deleted_transcription_ids: Vec::new(),
            deleted_pinned_resource_ids: Vec::new(),
            deleted_person_ids: Vec::new(),
            deleted_account_person_ids: Vec::new(),
            deleted_session_person_ids: Vec::new(),
        };

        let mut processed_ids: Vec<i64> = Vec::new();

        for (id, payload) in batch {
            let parsed = match serde_json::from_str::<crate::realtime::SyncMessage>(payload) {
                Ok(message) => message,
                Err(error) => {
                    warn!(error = %error, queue_id = %id, "Skipping malformed realtime queue mutation");
                    continue;
                }
            };

            let mut handled = true;

            match parsed {
                crate::realtime::SyncMessage::Account(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_account_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.accounts.push(CloudAccount {
                                id: mutation.id,
                                name: data.name,
                                slug: Some(data.slug).filter(|s| !s.is_empty()),
                                domain: data.domain,
                                industry: data.industry,
                                stage: data.stage,
                                disqualified_reason: data.disqualified_reason,
                                estimated_deal_size: data.estimated_deal_size,
                                priority: data.priority,
                                people_overrides: data.people_overrides,
                                custom_properties: data.custom_properties,
                                assignees: data.assignees,
                                vault_id: data.vault_id,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::AccountNote(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_note_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.account_notes.push(CloudAccountNote {
                                id: mutation.id,
                                account_id: Some(data.account_id),
                                title: data.title,
                                content: data.content,
                                crdt_state: data.crdt_state,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::AccountComment(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_comment_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.account_comments.push(CloudAccountComment {
                                id: mutation.id,
                                account_id: data.account_id,
                                parent_id: data.parent_id,
                                author_email: data.author_email,
                                content: data.content,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::AccountTask(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_task_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.account_tasks.push(CloudAccountTask {
                                id: mutation.id,
                                vault_id: data.vault_id,
                                account_id: data.account_id,
                                title: data.title,
                                details: data.details,
                                due_date: data.due_date,
                                status: data.status,
                                completed: data.completed,
                                assignees: data.assignees,
                                crdt_state: data.crdt_state,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::Session(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_session_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.sessions.push(CloudSession {
                                id: mutation.id,
                                account_id: data.account_id,
                                vault_id: Some(data.vault_id),
                                owner_email: None,
                                title: data.title,
                                slug: data.slug,
                                created_at: data.created_at,
                                ended_at: data.ended_at,
                                total_duration: data.total_duration,
                                metadata: data.metadata,
                                calendar_event_id: data.calendar_event_id,
                                calendar_event_status: data.calendar_event_status,
                                calendar_event_summary: data.calendar_event_summary,
                                calendar_event_start: data.calendar_event_start,
                                calendar_event_end: data.calendar_event_end,
                                meeting_class: data.meeting_class,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::SessionNote(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_session_note_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.session_notes.push(CloudSessionNote {
                                id: mutation.id,
                                session_id: Some(data.session_id),
                                title: data.title,
                                content: data.content,
                                crdt_state: data.crdt_state,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::Transcription(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_transcription_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.transcriptions.push(CloudTranscription {
                                id: mutation.id,
                                session_id: data.session_id,
                                speaker: data.speaker,
                                content: data.content,
                                timestamp: data.timestamp,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::PinnedResource(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_pinned_resource_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.pinned_resources.push(CloudPinnedResource {
                                id: mutation.id,
                                session_id: data.session_id,
                                account_id: data.account_id,
                                resource_type: data.resource_type,
                                title: data.title,
                                content: data.content,
                                url: data.url,
                                timestamp: data.timestamp,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::Person(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_person_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.people.push(CloudPerson {
                                person_identity: None,
                                id: mutation.id,
                                vault_id: data.vault_id,
                                canonical_email: data.canonical_email,
                                name: data.name,
                                title: data.title,
                                is_internal: data.is_internal,
                                internal_user_email: data.internal_user_email,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::AccountPerson(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_account_person_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.account_people.push(CloudAccountPerson {
                                id: mutation.id,
                                vault_id: data.vault_id,
                                account_id: data.account_id,
                                person_id: data.person_id,
                                override_role: data.override_role,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                crate::realtime::SyncMessage::SessionPerson(mutation) => match mutation.action {
                    crate::realtime::MutationAction::Delete => {
                        request.deleted_session_person_ids.push(mutation.id);
                    }
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        if let Some(data) = mutation.data {
                            request.session_people.push(CloudSessionPerson {
                                id: mutation.id,
                                vault_id: data.vault_id,
                                session_id: data.session_id,
                                person_id: data.person_id,
                                response_status: data.response_status,
                                is_self: data.is_self,
                                attendees_omitted: data.attendees_omitted,
                                source_event_id: data.source_event_id,
                                created_at: data.created_at,
                                updated_at: data.updated_at,
                            });
                        } else {
                            handled = false;
                        }
                    }
                },
                _ => {
                    handled = false;
                }
            }

            if handled {
                processed_ids.push(*id);
            }
        }

        let request_person_ids: HashSet<String> = request
            .people
            .iter()
            .map(|person| person.id.clone())
            .collect();
        let mut referenced_person_ids: HashSet<String> = request
            .account_people
            .iter()
            .map(|link| link.person_id.clone())
            .collect();
        referenced_person_ids.extend(
            request
                .session_people
                .iter()
                .map(|link| link.person_id.clone()),
        );
        let missing_person_ids: Vec<String> = referenced_person_ids
            .into_iter()
            .filter(|person_id| !request_person_ids.contains(person_id))
            .collect();
        let dependent_people = session_db
            .get_people_by_ids(&missing_person_ids)
            .map_err(|e| format!("Failed to load dependent people for realtime replay: {}", e))?;
        request
            .people
            .extend(dependent_people.into_iter().map(|person| CloudPerson {
                person_identity: None,
                id: person.id,
                vault_id: person.vault_id,
                canonical_email: person.canonical_email,
                name: person.name,
                title: person.title,
                is_internal: person.is_internal,
                internal_user_email: person.internal_user_email,
                created_at: person.created_at,
                updated_at: person.updated_at,
            }));

        let has_payload = !request.accounts.is_empty()
            || !request.account_notes.is_empty()
            || !request.account_comments.is_empty()
            || !request.account_tasks.is_empty()
            || !request.sessions.is_empty()
            || !request.session_notes.is_empty()
            || !request.transcriptions.is_empty()
            || !request.pinned_resources.is_empty()
            || !request.people.is_empty()
            || !request.account_people.is_empty()
            || !request.session_people.is_empty()
            || !request.deleted_account_ids.is_empty()
            || !request.deleted_note_ids.is_empty()
            || !request.deleted_comment_ids.is_empty()
            || !request.deleted_task_ids.is_empty()
            || !request.deleted_session_ids.is_empty()
            || !request.deleted_session_note_ids.is_empty()
            || !request.deleted_transcription_ids.is_empty()
            || !request.deleted_pinned_resource_ids.is_empty()
            || !request.deleted_person_ids.is_empty()
            || !request.deleted_account_person_ids.is_empty()
            || !request.deleted_session_person_ids.is_empty();

        if !has_payload || processed_ids.is_empty() {
            continue;
        }

        client
            .push_user_data(access_token, &request)
            .await
            .map_err(|e| format!("Failed to replay realtime queue via HTTP: {}", e))?;

        session_db
            .delete_realtime_mutations(&processed_ids)
            .map_err(|e| format!("Failed to prune replayed realtime queue rows: {}", e))?;
        replayed_rows += processed_ids.len();
    }

    if replayed_rows > 0 {
        let remaining = crate::realtime::flush_pending_mutations_now(handle).await;
        info!(
            replayed_rows,
            remaining_pending = remaining,
            "Replayed realtime queue via HTTP fallback"
        );
    }

    Ok(replayed_rows)
}

async fn http_catchup_apply_all(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    client: &CloudSyncClient,
    access_token: &str,
) -> Result<(), String> {
    const LIMIT: i64 = 500;
    const MAX_MESSAGES_PER_SYNC: usize = 5000;
    const MAX_CHUNK_IDS_PER_FETCH: usize = 200;

    // Load durable cursor
    let initial_since_seq = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        session_db.get_realtime_last_server_seq().unwrap_or(0)
    };

    if initial_since_seq == 0 {
        return Ok(());
    }

    let mut max_seq_seen = initial_since_seq;
    let mut applied = 0usize;

    use std::collections::HashMap;

    async fn flush_chunk_fetches(
        handle: &tauri::AppHandle,
        state: &crate::AppState,
        client: &CloudSyncClient,
        access_token: &str,
        pending: &mut HashMap<String, Vec<String>>,
    ) -> Result<(), String> {
        if pending.is_empty() {
            return Ok(());
        }

        let vault_ids: Vec<String> = pending.keys().cloned().collect();
        for vault_id in vault_ids {
            let Some(mut ids) = pending.remove(&vault_id) else {
                continue;
            };

            // If this vault isn't present locally, skip applying chunk bodies.
            let db = {
                let manager_guard = state.vault_manager.lock().unwrap();
                let Some(manager) = manager_guard.as_ref() else {
                    return Err("Vault manager not initialized".to_string());
                };
                manager.get_vault_db(&vault_id).ok()
            };

            let Some(db) = db else {
                continue;
            };

            while !ids.is_empty() {
                let take = ids.len().min(MAX_CHUNK_IDS_PER_FETCH);
                let batch_ids: Vec<String> = ids.drain(0..take).collect();

                let chunks = client
                    .fetch_vault_chunks_by_ids(access_token, &vault_id, batch_ids)
                    .await
                    .map_err(|e| e.to_string())?;

                let _ = store_cloud_chunks(handle, &db, &vault_id, chunks, Vec::new()).await?;
            }
        }

        Ok(())
    }

    let mut since_seq = initial_since_seq;
    let mut pending_chunk_fetches: HashMap<String, Vec<String>> = HashMap::new();

    loop {
        if applied >= MAX_MESSAGES_PER_SYNC {
            break;
        }

        let batch = client
            .catchup_all_page(access_token, since_seq, LIMIT)
            .await
            .map_err(|e| e.to_string())?;

        for payload in batch.messages {
            if applied >= MAX_MESSAGES_PER_SYNC {
                break;
            }

            let Ok(msg) = serde_json::from_str::<crate::realtime::SyncMessage>(&payload) else {
                continue;
            };

            match &msg {
                crate::realtime::SyncMessage::Chunk(m) => match m.action {
                    crate::realtime::MutationAction::Create
                    | crate::realtime::MutationAction::Update => {
                        pending_chunk_fetches
                            .entry(m.vault_id.clone())
                            .or_default()
                            .push(m.chunk_id.clone());
                    }
                    crate::realtime::MutationAction::Delete => {
                        let db = {
                            let manager_guard = state.vault_manager.lock().unwrap();
                            let Some(manager) = manager_guard.as_ref() else {
                                return Err("Vault manager not initialized".to_string());
                            };
                            manager.get_vault_db(&m.vault_id).ok()
                        };

                        let Some(db) = db else {
                            continue;
                        };

                        match db.lock() {
                            Ok(db_guard) => {
                                let _ = db_guard.delete_chunks_by_ids(&vec![m.chunk_id.clone()]);
                            }
                            Err(_) => {}
                        };
                    }
                },
                _ => {
                    crate::realtime::apply_sync_message_from_server(handle, msg).await;
                }
            }

            applied += 1;
        }

        flush_chunk_fetches(
            handle,
            state,
            client,
            access_token,
            &mut pending_chunk_fetches,
        )
        .await?;

        if batch.last_seq > max_seq_seen {
            max_seq_seen = batch.last_seq;
        }

        if !batch.has_more {
            break;
        }

        since_seq = batch.last_seq;
        tokio::task::yield_now().await;
    }

    // Persist cursor
    if max_seq_seen > initial_since_seq {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        let _ = session_db.set_realtime_last_server_seq(max_seq_seen);
    }

    Ok(())
}

fn apply_pulled_user_data_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    data: &UserDataSync,
    min_cursor: i64,
    reason: &str,
    persist_sync_cursor: bool,
) -> Result<(), String> {
    // If a cloud payload is missing vault_id (legacy), we must still assign one locally
    // because accounts are vault-scoped and enforced at the DB level.
    let fallback_vault_id: Option<String> =
        state.vault_manager.lock().ok().and_then(|manager_guard| {
            manager_guard.as_ref().and_then(|manager| {
                manager.get_default_indexing_vault_id().ok().or_else(|| {
                    manager
                        .get_workspace_config()
                        .ok()
                        .and_then(|config| config.active_vaults.first().map(|v| v.vault_id.clone()))
                })
            })
        });

    let current_user_email = get_active_profile_email(handle);

    // Apply changes to local database
    {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;

        // Apply deleted items first (in reverse dependency order)
        for id in &data.deleted_pinned_resource_ids {
            let _ = session_db.delete_pinned_resource_by_id(id);
        }
        for id in &data.deleted_talk_track_ids {
            let _ = session_db.delete_talk_track_by_cloud_id(id);
        }
        for id in &data.deleted_session_person_ids {
            let _ = session_db.delete_session_person(id);
        }
        for id in &data.deleted_account_person_ids {
            let _ = session_db.delete_account_person(id);
        }
        for id in &data.deleted_person_ids {
            let _ = session_db.delete_person(id);
        }
        for id in &data.deleted_transcription_ids {
            let _ = session_db.delete_transcription_by_cloud_id(id);
        }
        for id in &data.deleted_session_note_ids {
            let _ = session_db.delete_session_note_by_cloud_id(id);
        }
        for id in &data.deleted_session_ids {
            let _ = session_db.delete_session_by_cloud_id(id);
        }
        for id in &data.deleted_note_ids {
            let _ = session_db.delete_account_note_by_cloud_id(id);
        }
        for id in &data.deleted_comment_ids {
            let _ = session_db.delete_account_comment_by_cloud_id(id);
        }
        for id in &data.deleted_task_ids {
            let _ = session_db.delete_account_task_by_cloud_id(id);
        }
        let merged_ids: std::collections::HashSet<&str> = data
            .account_merges
            .iter()
            .map(|redirect| redirect.source_id.as_str())
            .collect();
        for id in &data.deleted_account_ids {
            if !merged_ids.contains(id.as_str()) {
                let _ = session_db.delete_account_by_cloud_id(id);
            }
        }
        for redirect in &data.account_merges {
            session_db
                .prepare_account_merge(redirect)
                .map_err(|e| e.to_string())?;
        }

        // Upsert accounts first
        for account in &data.accounts {
            let effective_vault_id = account
                .vault_id
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .or(fallback_vault_id.as_deref());
            let Some(effective_vault_id) = effective_vault_id else {
                warn!(cloud_id = %account.id, "Skipping cloud account missing vault_id (no fallback vault available)");
                continue;
            };

            let local_account_id = session_db.upsert_account_from_cloud(
                &account.id,
                &account.name,
                account.slug.as_deref(),
                account.domain.as_deref(),
                account.industry.as_deref(),
                account.stage.as_deref(),
                account.disqualified_reason.as_deref(),
                account.estimated_deal_size,
                account.priority.as_deref(),
                account.people_overrides.as_deref(),
                account.custom_properties.as_deref(),
                effective_vault_id,
                Some(&account.assignees),
                account.created_at,
                account.updated_at,
            );
            let _ = local_account_id;
        }

        for redirect in &data.account_merges {
            session_db
                .apply_account_merge(redirect)
                .map_err(|e| e.to_string())?;
        }

        for note in &data.account_notes {
            if let Some(account_id) = &note.account_id {
                let _ = session_db.upsert_account_note_from_cloud(
                    &note.id,
                    account_id,
                    note.title.as_deref(),
                    &note.content,
                    note.crdt_state.as_deref(),
                    note.created_at,
                    note.updated_at,
                    Some("http_pull"),
                );
            }
        }

        for comment in &data.account_comments {
            let _ = session_db.upsert_account_comment_from_cloud(
                &comment.id,
                &comment.account_id,
                comment.parent_id.as_deref(),
                comment.author_email.as_deref(),
                &comment.content,
                comment.created_at,
                comment.updated_at,
            );
        }

        for task in &data.account_tasks {
            let _ = session_db.upsert_account_task_from_cloud(
                &task.id,
                &task.vault_id,
                &task.account_id,
                &task.title,
                task.details.as_deref(),
                task.due_date.as_deref(),
                &task.status,
                task.completed,
                &task.assignees,
                task.crdt_state.as_deref(),
                Some("http_pull"),
                task.created_at,
                task.updated_at,
            );
        }

        // Apply server-authored stage transitions. INSERT OR IGNORE keyed on
        // the server UUID so replays are idempotent.
        for transition in &data.account_stage_transitions {
            let _ = session_db.upsert_account_stage_transition_from_cloud(
                &transition.id,
                &transition.account_id,
                transition.from_stage.as_deref(),
                transition.to_stage.as_deref(),
                transition.transitioned_at,
            );
        }

        for session in &data.sessions {
            let owner_email = session
                .owner_email
                .as_deref()
                .or(current_user_email.as_deref());
            let _ = session_db.upsert_session_from_cloud(
                &session.id,
                session.account_id.as_deref(),
                session.vault_id.as_deref(),
                session.title.as_deref(),
                session.created_at,
                session.ended_at,
                session.total_duration,
                session.metadata.as_deref(),
                session.calendar_event_id.as_deref(),
                session.calendar_event_status.as_deref(),
                session.calendar_event_summary.as_deref(),
                session.calendar_event_start.as_deref(),
                session.calendar_event_end.as_deref(),
                session.meeting_class.as_deref(),
                session.updated_at,
                owner_email,
            );
        }

        for note in &data.session_notes {
            let _ = session_db.upsert_session_note_from_cloud(
                &note.id,
                note.session_id.as_deref(),
                note.title.as_deref(),
                &note.content,
                note.crdt_state.as_deref(),
                note.created_at,
                note.updated_at,
                Some("http_pull"),
            );
        }

        for transcription in &data.transcriptions {
            let _ = session_db.upsert_transcription_from_cloud(
                &transcription.id,
                &transcription.session_id,
                &transcription.speaker,
                &transcription.content,
                transcription.timestamp,
            );
        }

        for resource in &data.pinned_resources {
            let _ = session_db.upsert_pinned_resource_from_cloud(
                &resource.id,
                resource.session_id.as_deref(),
                resource.account_id.as_deref(),
                &resource.resource_type,
                &resource.title,
                &resource.content,
                resource.url.as_deref(),
                resource.timestamp,
            );
        }

        for track in &data.talk_tracks {
            let _ = session_db.upsert_talk_track_from_cloud(
                &track.id,
                &track.title,
                &track.content,
                track.icon.as_deref(),
                track.sort_order,
                Some(&track.vault_id),
                track.crdt_state.as_deref(),
                track.created_at,
                track.updated_at,
                Some("http_pull"),
            );
        }

        for person in &data.people {
            let _ = session_db.upsert_person(
                &person.id,
                &person.vault_id,
                &person.canonical_email,
                person.name.as_deref(),
                person.title.as_deref(),
                person.is_internal,
                person.internal_user_email.as_deref(),
                person.created_at,
                person.updated_at,
            );
            let _ = session_db.set_person_identity_from_cloud(
                &person.id,
                person.person_identity.as_deref(),
                person.updated_at,
            );
        }

        for link in &data.account_people {
            let _ = session_db.upsert_account_person(
                &link.id,
                &link.vault_id,
                &link.account_id,
                &link.person_id,
                link.override_role.as_deref(),
                link.created_at,
                link.updated_at,
            );
        }

        for link in &data.session_people {
            let _ = session_db.upsert_session_person(
                &link.id,
                &link.vault_id,
                &link.session_id,
                &link.person_id,
                link.response_status.as_deref(),
                link.is_self,
                link.attendees_omitted,
                link.source_event_id.as_deref(),
                link.created_at,
                link.updated_at,
            );
        }

        // Keep a durable cursor for deterministic pull convergence.
        let server_cursor = if data.server_version > 0 {
            data.server_version
        } else {
            1
        };
        let people_ids: Vec<String> = data.people.iter().map(|person| person.id.clone()).collect();
        let account_people_ids: Vec<String> = data
            .account_people
            .iter()
            .map(|link| link.id.clone())
            .collect();
        let session_people_ids: Vec<String> = data
            .session_people
            .iter()
            .map(|link| link.id.clone())
            .collect();
        let _ = session_db.mark_people_synced_to_updated_at(&people_ids);
        let _ = session_db.mark_account_people_synced_to_updated_at(&account_people_ids);
        let _ = session_db.mark_session_people_synced_to_updated_at(&session_people_ids);
        if persist_sync_cursor {
            let next_cursor = std::cmp::max(
                crate::sessions::SessionDB::normalize_unix_seconds(min_cursor),
                server_cursor,
            );
            let _ = session_db.set_user_data_sync_version(next_cursor);
        }
    }

    crate::sync_events::emit_sync_data_changed(
        handle,
        reason,
        &[
            crate::sync_events::SyncDomain::Accounts,
            crate::sync_events::SyncDomain::Sessions,
            crate::sync_events::SyncDomain::SessionNotes,
            crate::sync_events::SyncDomain::AccountNotes,
            crate::sync_events::SyncDomain::AccountComments,
            crate::sync_events::SyncDomain::AccountTasks,
            crate::sync_events::SyncDomain::PinnedResources,
            crate::sync_events::SyncDomain::People,
            crate::sync_events::SyncDomain::TalkTracks,
        ],
    );

    Ok(())
}

pub(crate) fn apply_admin_workspace_data_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    data: &UserDataSync,
) -> Result<(), String> {
    apply_pulled_user_data_internal(handle, state, data, 1, "admin_workspace_snapshot", false)
}

async fn snapshot_pull_user_data_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    client: &CloudSyncClient,
    access_token: &str,
) -> Result<(), String> {
    crate::ensure_admin_workspace_writes_disabled(handle, "ordinary snapshot pull")?;
    info!("Snapshot pulling user data (since=0)");

    let data = client
        .pull_user_data(access_token, 0)
        .await
        .map_err(|e| e.to_string())?;

    apply_pulled_user_data_internal(handle, state, &data, 1, "http_pull_user_data", true)?;

    // Treat a full snapshot as a persistence-acknowledgement audit. Older
    // clients could mark an account synced after only handing it to a socket,
    // or after a mixed HTTP push where the server stripped that row. A local
    // active-workspace account absent from the authoritative snapshot (and not
    // returned as a tombstone, which apply above already removes) must be sent
    // again by the immediately-following HTTP push.
    let active_vault_ids = state
        .vault_manager
        .lock()
        .ok()
        .and_then(|manager_guard| {
            manager_guard
                .as_ref()
                .and_then(|manager| manager.get_workspace_config().ok())
        })
        .map(|config| {
            config
                .active_vaults
                .into_iter()
                .map(|vault| vault.vault_id)
                .collect::<HashSet<_>>()
        })
        .unwrap_or_default();

    if !active_vault_ids.is_empty() {
        let snapshot_account_ids = data
            .accounts
            .iter()
            .map(|account| account.id.as_str())
            .collect::<HashSet<_>>();
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        let missing_account_ids = session_db
            .get_all_accounts()
            .map_err(|e| format!("Failed to audit account snapshot: {}", e))?
            .into_iter()
            .filter(|account| {
                account
                    .vault_id
                    .as_ref()
                    .is_some_and(|vault_id| active_vault_ids.contains(vault_id))
                    && !snapshot_account_ids.contains(account.id.as_str())
            })
            .map(|account| account.id)
            .collect::<Vec<_>>();

        let redirtied = session_db
            .mark_accounts_unsynced(&missing_account_ids)
            .map_err(|e| format!("Failed to queue accounts missing from snapshot: {}", e))?;
        if redirtied > 0 {
            info!(
                redirtied,
                "Queued active-workspace accounts missing from server snapshot for repair"
            );
        }
    }

    Ok(())
}

async fn incremental_pull_user_data_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    client: &CloudSyncClient,
    access_token: &str,
) -> Result<(), String> {
    crate::ensure_admin_workspace_writes_disabled(handle, "ordinary incremental pull")?;
    let since = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        session_db.get_user_data_sync_version().unwrap_or(0)
    };

    info!(since, "Incremental pulling user data");
    let data = client
        .pull_user_data(access_token, since)
        .await
        .map_err(|e| e.to_string())?;

    apply_pulled_user_data_internal(
        handle,
        state,
        &data,
        since,
        "http_pull_user_data_incremental",
        true,
    )
}

/// Refresh local records after a mutation that already ran on the server.
///
/// Unlike `trigger_sync_internal`, this deliberately skips vault discovery,
/// local pushes, terms, chunk sync, and realtime queue replay. The server-side
/// mutation only needs its newly-authored user-data rows pulled into SQLite.
pub async fn pull_user_data_after_server_mutation(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    access_token: &str,
) -> Result<(), String> {
    wait_for_session_db_ready(state, 10_000).await?;
    let client = CloudSyncClient::new(SyncConfig::default());
    let since = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|error| format!("Failed to lock session db: {error}"))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        session_db.get_user_data_sync_version().unwrap_or(0)
    };

    if since == 0 {
        snapshot_pull_user_data_internal(handle, state, &client, access_token).await
    } else {
        incremental_pull_user_data_internal(handle, state, &client, access_token).await
    }
}

async fn wait_for_session_db_ready(state: &crate::AppState, timeout_ms: u64) -> Result<(), String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if let Ok(db_guard) = state.session_db.lock() {
            if db_guard.is_some() {
                return Ok(());
            }
        }

        if std::time::Instant::now() >= deadline {
            return Err("Session DB not initialized".to_string());
        }

        tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    }
}

#[tauri::command]
pub async fn bootstrap_user_data_from_cloud(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    wait_for_session_db_ready(state.inner(), 10_000).await?;

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());

    let since = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        session_db.get_user_data_sync_version().unwrap_or(0)
    };

    if since == 0 {
        snapshot_pull_user_data_internal(&handle, state.inner(), &client, &access_token).await?;
        incremental_pull_user_data_internal(&handle, state.inner(), &client, &access_token).await?;
    } else {
        incremental_pull_user_data_internal(&handle, state.inner(), &client, &access_token).await?;
    }

    Ok(())
}

// ============================================================================
// Vault Vocabulary & Acronyms Sync
// ============================================================================

/// Internal function to sync vault vocabulary and acronyms.
/// Pulls from vault and merges with local, then pushes local additions back.
async fn sync_org_terms_internal(
    handle: &tauri::AppHandle,
    client: &CloudSyncClient,
    access_token: &str,
    vault_id: &str,
) -> Result<(), String> {
    info!(vault_id = %vault_id, "Syncing vault vocabulary and acronyms");

    crate::vocabulary::set_active_vault(Some(vault_id.to_string()));
    crate::acronyms::set_active_vault(Some(vault_id.to_string()));

    // Get current local vocabulary and acronyms
    let local_vocab = crate::vocabulary::get_vocabulary_for_vault(Some(vault_id));
    let local_acronyms = crate::acronyms::get_acronyms_for_vault(Some(vault_id));

    // Pull vault terms from cloud
    let org_terms = client
        .get_org_terms(access_token, vault_id)
        .await
        .map_err(|e| format!("Failed to get vault terms: {}", e))?;

    info!(
        vault_id = %vault_id,
        org_vocab_count = org_terms.vocabulary.terms.len(),
        org_acronyms_count = org_terms.acronyms.entries.len(),
        local_vocab_count = local_vocab.terms.len(),
        local_acronyms_count = local_acronyms.mappings.len(),
        "Got vault terms from cloud"
    );

    // Merge vault vocabulary with local (vault terms are added to local)
    let mut merged_vocab = local_vocab.clone();
    for term in &org_terms.vocabulary.terms {
        if !merged_vocab.terms.contains(term) {
            merged_vocab.terms.push(term.clone());
        }
    }

    // Set merged vocabulary
    if merged_vocab.terms.len() > local_vocab.terms.len() {
        crate::vocabulary::set_vocabulary(merged_vocab.clone());
        // Persist to disk
        if let Some(app_data_dir) = crate::get_workspace_app_data_dir(handle) {
            if let Err(e) = crate::vocabulary::persist_vocabulary(&app_data_dir).await {
                warn!(error = %e, "Failed to persist merged vocabulary");
            }
        }
        info!(
            count = merged_vocab.terms.len(),
            "Merged vault vocabulary into local"
        );
    }

    // Merge vault acronyms with local (vault acronyms are added to local)
    let mut merged_acronyms = local_acronyms.clone();
    for entry in &org_terms.acronyms.entries {
        // Only add if not already present locally
        if !merged_acronyms
            .mappings
            .contains_key(&entry.acronym.to_uppercase())
        {
            merged_acronyms
                .mappings
                .insert(entry.acronym.to_uppercase(), entry.expansion.clone());
        }
    }

    // Set merged acronyms
    if merged_acronyms.mappings.len() > local_acronyms.mappings.len() {
        crate::acronyms::set_acronyms(merged_acronyms.clone());
        // Persist to disk
        if let Some(app_data_dir) = crate::get_workspace_app_data_dir(handle) {
            if let Err(e) = crate::acronyms::persist_acronyms(&app_data_dir).await {
                warn!(error = %e, "Failed to persist merged acronyms");
            }
        }
        info!(
            count = merged_acronyms.mappings.len(),
            "Merged vault acronyms into local"
        );
    }

    // Push local vocabulary terms to vault
    // Only push terms that aren't already in vault
    let local_only_terms: Vec<String> = local_vocab
        .terms
        .iter()
        .filter(|t| !org_terms.vocabulary.terms.contains(t))
        .cloned()
        .collect();

    if !local_only_terms.is_empty() {
        // Combine vault terms with local-only terms for the push
        let all_terms: Vec<String> = org_terms
            .vocabulary
            .terms
            .iter()
            .chain(local_only_terms.iter())
            .cloned()
            .collect();

        match client
            .update_org_vocabulary(access_token, vault_id, all_terms)
            .await
        {
            Ok(_) => {
                info!(
                    vault_id = %vault_id,
                    new_terms = local_only_terms.len(),
                    "Pushed local vocabulary to vault"
                );
            }
            Err(e) => {
                warn!(error = %e, "Failed to push vocabulary to vault");
            }
        }
    }

    // Push local acronyms to vault
    // Only push acronyms that aren't already in vault
    let org_acronym_set: std::collections::HashSet<String> = org_terms
        .acronyms
        .entries
        .iter()
        .map(|e| e.acronym.to_uppercase())
        .collect();

    let local_only_acronyms: Vec<OrgAcronymEntry> = local_acronyms
        .mappings
        .iter()
        .filter(|(k, _)| !org_acronym_set.contains(&k.to_uppercase()))
        .map(|(k, v)| OrgAcronymEntry {
            acronym: k.clone(),
            expansion: v.clone(),
            created_by: String::new(), // Will be set by server
            updated_at: 0,
        })
        .collect();

    if !local_only_acronyms.is_empty() {
        // Combine vault acronyms with local-only acronyms for the push
        let mut all_entries = org_terms.acronyms.entries.clone();
        all_entries.extend(local_only_acronyms.clone());

        match client
            .update_org_acronyms(access_token, vault_id, all_entries)
            .await
        {
            Ok(_) => {
                info!(
                    vault_id = %vault_id,
                    new_acronyms = local_only_acronyms.len(),
                    "Pushed local acronyms to vault"
                );
            }
            Err(e) => {
                warn!(error = %e, "Failed to push acronyms to vault");
            }
        }
    }

    // Emit event to refresh UI
    let _ = handle.emit("vocabulary-updated", ());
    let _ = handle.emit("acronyms-updated", ());

    Ok(())
}

/// Trigger manual sync for all cloud-enabled vaults
/// Also auto-creates local vaults for org memberships
#[tauri::command]
pub async fn trigger_sync(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<SyncManagerStatus, String> {
    // Acquire background write gate so manual sync doesn't overlap with
    // calendar sync or automatic background sync.
    let _gate = state.background_write_gate.lock().await;
    // Manual sync always does full sync (including user-data)
    trigger_sync_internal(handle, state.inner(), false, SyncTriggerSource::Manual).await
}

pub fn trigger_sync_soon(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(state) = handle.try_state::<crate::AppState>() else {
            return;
        };
        let _gate = state.background_write_gate.lock().await;
        let _ = trigger_sync_internal(handle.clone(), &state, false, SyncTriggerSource::Background)
            .await;
    });
}

#[derive(Clone, Copy, Debug)]
pub enum SyncTriggerSource {
    Manual,
    Background,
}

impl SyncTriggerSource {
    fn as_str(self) -> &'static str {
        match self {
            SyncTriggerSource::Manual => "manual",
            SyncTriggerSource::Background => "background",
        }
    }
}

async fn wait_for_realtime_auth_grace(handle: &tauri::AppHandle) -> bool {
    let Some(realtime_state) = handle.try_state::<crate::realtime::RealtimeState>() else {
        return false;
    };

    if !realtime_state.enabled.load(Ordering::Relaxed) {
        return false;
    }

    const MAX_WAIT_MS: u64 = 1500;
    const POLL_MS: u64 = 100;
    let mut waited_ms = 0;

    while waited_ms < MAX_WAIT_MS {
        if matches!(
            realtime_state.get_status().await,
            crate::realtime::ConnectionStatus::Authenticated
        ) {
            return true;
        }

        tokio::time::sleep(tokio::time::Duration::from_millis(POLL_MS)).await;
        waited_ms += POLL_MS;
    }

    matches!(
        realtime_state.get_status().await,
        crate::realtime::ConnectionStatus::Authenticated
    )
}

fn schedule_vault_chunk_sync(
    handle: tauri::AppHandle,
    vault_id: String,
    source: SyncTriggerSource,
) -> bool {
    let Some(sync_state) = handle.try_state::<SyncManagerState>() else {
        return false;
    };

    let should_spawn = {
        let mut inflight = match sync_state.inflight_vault_chunk_syncs.lock() {
            Ok(guard) => guard,
            Err(_) => return false,
        };

        if inflight.contains(&vault_id) {
            false
        } else {
            inflight.insert(vault_id.clone());
            true
        }
    };

    if !should_spawn {
        return false;
    }

    sync_state.is_content_syncing.store(true, Ordering::Relaxed);

    tauri::async_runtime::spawn(async move {
        let result = if let Some(state) = handle.try_state::<crate::AppState>() {
            sync_vault_from_cloud_internal(handle.clone(), &state, vault_id.clone()).await
        } else {
            Err("App state not initialized".to_string())
        };

        match result {
            Ok(res) => {
                info!(
                    vault_id = %vault_id,
                    source = source.as_str(),
                    chunks_inserted = res.chunks_inserted,
                    chunks_deleted = res.chunks_deleted,
                    "Background vault chunk sync finished"
                );
            }
            Err(error) => {
                warn!(
                    vault_id = %vault_id,
                    source = source.as_str(),
                    error = %error,
                    "Background vault chunk sync failed"
                );
            }
        }

        if let Some(sync_state) = handle.try_state::<SyncManagerState>() {
            let remaining = match sync_state.inflight_vault_chunk_syncs.lock() {
                Ok(mut inflight) => {
                    inflight.remove(&vault_id);
                    inflight.len()
                }
                Err(_) => 0,
            };

            sync_state
                .is_content_syncing
                .store(remaining > 0, Ordering::Relaxed);
        }
    });

    true
}

/// Internal sync implementation
///
/// `is_background_sync`: If true, skip HTTP user-data sync when WebSocket is active
/// (following Linear's pattern: WS handles realtime mutations, HTTP only for bootstrap/reconnect)
pub async fn trigger_sync_internal(
    handle: tauri::AppHandle,
    state: &crate::AppState,
    is_background_sync: bool,
    source: SyncTriggerSource,
) -> Result<SyncManagerStatus, String> {
    let sync_state = handle
        .try_state::<SyncManagerState>()
        .ok_or("Sync state not initialized")?;

    if sync_state.is_syncing.load(Ordering::Relaxed) {
        return Err("Sync already in progress".to_string());
    }

    sync_state.is_syncing.store(true, Ordering::Relaxed);

    // Get access token first - if not authenticated, skip sync
    let access_token = match CloudSyncClient::get_valid_access_token(&handle).await {
        Ok(token) => token,
        Err(e) => {
            sync_state.is_syncing.store(false, Ordering::Relaxed);
            debug!(error = %e, "Skipping sync - not authenticated");
            return Err(e.to_string());
        }
    };

    let client = CloudSyncClient::new(SyncConfig::default());

    // NOTE: We do NOT auto-create vaults from cloud during sync.
    // Vaults should only be created:
    // 1. Manually by the user (Create Vault button)
    // 2. When explicitly importing an org vault (import_org_vault command)
    //
    // Auto-creating during sync causes problems:
    // - If user deletes a vault locally, sync would recreate it from cloud
    // - Personal vaults from other devices have different IDs, causing duplicates
    // - Organization vaults should be explicitly imported, not auto-created

    // Only sync vaults active in the current workspace.
    let (
        vaults,
        active_vault_id,
        current_workspace_fiscal_year_config,
        mut current_workspace_account_stages,
        mut current_workspace_calendar_domain_rules,
    ) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        let manager = manager_guard
            .as_ref()
            .ok_or("Vault manager not initialized")?;
        let workspace_config = manager.get_workspace_config().ok();
        let active_vault_ids = workspace_config
            .as_ref()
            .map(|config| {
                config
                    .active_vaults
                    .iter()
                    .map(|vault| vault.vault_id.clone())
                    .collect::<std::collections::HashSet<_>>()
            })
            .unwrap_or_default();
        let vaults = manager
            .list_vaults()
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter(|vault| active_vault_ids.contains(&vault.id))
            .collect::<Vec<_>>();
        let active_vault_id = workspace_config.as_ref().and_then(|config| {
            config
                .active_vaults
                .first()
                .map(|vault| vault.vault_id.clone())
        });
        let current_workspace_fiscal_year_config = workspace_config
            .as_ref()
            .map(|config| config.fiscal_year_config.clone());
        // Snapshot pre-pull stages; will be refreshed after pull to avoid race condition
        let current_workspace_account_stages = workspace_config
            .as_ref()
            .map(|config| config.account_stages.clone());
        let current_workspace_calendar_domain_rules = workspace_config
            .as_ref()
            .map(|config| config.calendar_domain_rules.clone());
        drop(workspace_config);
        (
            vaults,
            active_vault_id,
            current_workspace_fiscal_year_config,
            current_workspace_account_stages,
            current_workspace_calendar_domain_rules,
        )
    };

    let total_inserted = 0;
    let total_deleted = 0;
    let mut last_error: Option<String> = None;
    let mut source_push_failed_count = 0usize;
    let mut source_push_skipped_read_only_count = 0usize;
    let mut first_source_push_error: Option<String> = None;
    let vault_content_sync_enabled = sync_state
        .vault_content_sync_enabled
        .load(Ordering::Relaxed);

    // Sync all local vaults for consistent cross-device behavior.
    // Preserve cloud org linkage when local org_id metadata is missing/stale.
    let (cloud_vaults_prefetch, cloud_vault_permissions_known) = match client
        .list_vaults(&access_token)
        .await
    {
        Ok(cloud_vaults) => (cloud_vaults, true),
        Err(error) => {
            warn!(error = %error, "Failed to prefetch cloud vault metadata; continuing with local org linkage and optimistic push behavior");
            (Vec::new(), false)
        }
    };

    let has_any_writable_cloud_vault = if cloud_vault_permissions_known {
        cloud_vaults_prefetch
            .iter()
            .any(|vault| permission_allows_write(&vault.permission))
    } else {
        // If permission prefetch failed, don't risk suppressing valid writes.
        true
    };

    if !has_any_writable_cloud_vault {
        info!("Detected read-only cloud access; user-data push will be skipped");
    }

    let cloud_vault_org_by_id: std::collections::HashMap<String, Option<String>> =
        cloud_vaults_prefetch
            .iter()
            .map(|vault| (vault.vault_id.clone(), vault.org_id.clone()))
            .collect();

    let cloud_vault_write_permissions: std::collections::HashMap<String, bool> =
        cloud_vaults_prefetch
            .iter()
            .map(|vault| {
                (
                    vault.vault_id.clone(),
                    permission_allows_write(&vault.permission),
                )
            })
            .collect();

    let cloud_vault_by_id: std::collections::HashMap<String, CloudVaultInfo> =
        cloud_vaults_prefetch
            .iter()
            .cloned()
            .map(|vault| (vault.vault_id.clone(), vault))
            .collect();

    for vault in vaults {
        // If cloud has newer vault metadata (e.g. a rename from another device), apply it locally
        // BEFORE registering this vault, otherwise this device could clobber the cloud with stale
        // local metadata.
        let mut vault_name_for_register = vault.name.clone();

        let register_org_id = vault.org_id.as_deref().or_else(|| {
            cloud_vault_org_by_id
                .get(&vault.id)
                .and_then(|org| org.as_deref())
        });

        let mut register_org_id_string: Option<String> = register_org_id.map(|s| s.to_string());

        if let Some(cloud_vault) = cloud_vault_by_id.get(&vault.id) {
            if should_update_vault_from_cloud(vault.updated_at, cloud_vault.last_modified) {
                let mut name_update: Option<String> = None;
                if cloud_vault.name != vault.name {
                    name_update = Some(cloud_vault.name.clone());
                    vault_name_for_register = cloud_vault.name.clone();
                }

                let mut org_update: Option<String> = None;
                if cloud_vault.org_id != vault.org_id {
                    org_update = normalize_org_id_for_update(cloud_vault.org_id.as_deref());
                    register_org_id_string = cloud_vault.org_id.clone();
                }

                if name_update.is_some() || org_update.is_some() {
                    let persist_result = {
                        let manager_guard = state.vault_manager.lock().unwrap();
                        if let Some(manager) = manager_guard.as_ref() {
                            manager
                                .update_vault(
                                    &vault.id,
                                    crate::vaults::VaultUpdate {
                                        name: name_update,
                                        org_id: org_update,
                                        ..Default::default()
                                    },
                                )
                                .map(|_| ())
                        } else {
                            Err(anyhow::anyhow!("Vault manager not initialized"))
                        }
                    };

                    if let Err(error) = persist_result {
                        warn!(vault_id = %vault.id, error = %error, "Failed to apply cloud vault metadata locally");
                    }
                }

                if active_vault_id.as_deref() == Some(vault.id.as_str()) {
                    if let Some(cloud_fiscal_config) = cloud_vault.fiscal_year_config.as_ref() {
                        let persist_result = {
                            let manager_guard = state.vault_manager.lock().unwrap();
                            if let Some(manager) = manager_guard.as_ref() {
                                manager
                                    .update_fiscal_year_config(crate::vaults::FiscalYearConfig {
                                        enabled: cloud_fiscal_config.enabled,
                                        start_month: cloud_fiscal_config.start_month,
                                        start_day: cloud_fiscal_config.start_day,
                                    })
                                    .map(|_| ())
                            } else {
                                Err(anyhow::anyhow!("Vault manager not initialized"))
                            }
                        };

                        if let Err(error) = persist_result {
                            warn!(vault_id = %vault.id, error = %error, "Failed to apply cloud fiscal year config locally");
                        }
                    }

                    if let Some(cloud_stages_json) = cloud_vault.account_stages.as_ref() {
                        // Parse cloud stages (handles both legacy string[] and rich StageConfig[] formats)
                        if let Ok(cloud_stages) = serde_json::from_value::<
                            Vec<crate::vaults::StageConfig>,
                        >(
                            cloud_stages_json.clone()
                        )
                        .or_else(|_| {
                            // Fallback: try parsing as Vec<String> and convert
                            serde_json::from_value::<Vec<String>>(cloud_stages_json.clone()).map(
                                |names| {
                                    names
                                        .into_iter()
                                        .map(|n| crate::vaults::StageConfig {
                                            name: n.clone(),
                                            color: crate::vaults::default_config_for_stage_name(&n)
                                                .color,
                                            icon: crate::vaults::default_config_for_stage_name(&n)
                                                .icon,
                                        })
                                        .collect()
                                },
                            )
                        }) {
                            let persist_result = {
                                let manager_guard = state.vault_manager.lock().unwrap();
                                if let Some(manager) = manager_guard.as_ref() {
                                    manager.update_account_stages(cloud_stages).map(|_| ())
                                } else {
                                    Err(anyhow::anyhow!("Vault manager not initialized"))
                                }
                            };

                            if let Err(error) = persist_result {
                                warn!(vault_id = %vault.id, error = %error, "Failed to apply cloud account stages locally");
                            }

                            // Refresh snapshot after pull to prevent stale push
                            if active_vault_id.as_deref() == Some(vault.id.as_str()) {
                                let manager_guard = state.vault_manager.lock().unwrap();
                                if let Some(manager) = manager_guard.as_ref() {
                                    if let Ok(refreshed) = manager.get_workspace_config() {
                                        current_workspace_account_stages =
                                            Some(refreshed.account_stages);
                                    }
                                }
                            }
                        }
                    }

                    if let Some(cloud_domain_rules) = cloud_vault.calendar_domain_rules.as_ref() {
                        let persist_result = {
                            let manager_guard = state.vault_manager.lock().unwrap();
                            if let Some(manager) = manager_guard.as_ref() {
                                manager
                                    .update_calendar_domain_rules_for_vault(
                                        &vault.id,
                                        cloud_domain_rules.clone(),
                                    )
                                    .map(|_| ())
                            } else {
                                Err(anyhow::anyhow!("Vault manager not initialized"))
                            }
                        };

                        if let Err(error) = persist_result {
                            warn!(vault_id = %vault.id, error = %error, "Failed to apply cloud calendar domain rules locally");
                        }

                        // Refresh snapshot after pull to prevent stale push
                        if active_vault_id.as_deref() == Some(vault.id.as_str()) {
                            let manager_guard = state.vault_manager.lock().unwrap();
                            if let Some(manager) = manager_guard.as_ref() {
                                if let Ok(refreshed) = manager.get_workspace_config() {
                                    current_workspace_calendar_domain_rules =
                                        Some(refreshed.calendar_domain_rules);
                                }
                            }
                        }
                    }
                }
            }
        }

        // Determine writability from prefetch (if known). Unknown means we should try register.
        let prefetched_can_write = cloud_vault_write_permissions.get(&vault.id).copied();
        let mut can_push_to_cloud = prefetched_can_write.unwrap_or(true);
        let register_fiscal_year_config = if active_vault_id.as_deref() == Some(vault.id.as_str()) {
            current_workspace_fiscal_year_config.as_ref()
        } else {
            None
        };
        let register_account_stages: Option<&[crate::vaults::StageConfig]> =
            if active_vault_id.as_deref() == Some(vault.id.as_str()) {
                current_workspace_account_stages.as_deref()
            } else {
                None
            };
        let register_calendar_domain_rules =
            if active_vault_id.as_deref() == Some(vault.id.as_str()) {
                current_workspace_calendar_domain_rules.as_ref()
            } else {
                None
            };

        // Register vault in cloud (updates name/org if changed), but skip for known read-only vaults.
        if prefetched_can_write == Some(false) {
            info!(
                vault_id = %vault.id,
                name = %vault.name,
                "Skipping vault register for read-only cloud vault"
            );
        } else {
            match client
                .register_vault(
                    &access_token,
                    &vault.id,
                    &vault_name_for_register,
                    None,
                    vault.logo_url.as_deref(),
                    register_org_id_string.as_deref(),
                    register_fiscal_year_config,
                    register_account_stages,
                    register_calendar_domain_rules,
                )
                .await
            {
                Ok(cloud_vault) => {
                    debug!(
                        vault_id = %vault.id,
                        cloud_owner = %cloud_vault.owner_email,
                        "Vault registered/verified in cloud"
                    );

                    can_push_to_cloud = permission_allows_write(&cloud_vault.permission);
                }
                Err(e) => {
                    warn!(vault_id = %vault.id, error = %e, "Failed to register vault in cloud");
                    if is_auth_or_permission_error(&e.to_string()) {
                        can_push_to_cloud = false;
                    } else {
                        last_error = Some(e.to_string());
                        can_push_to_cloud = false;
                    }
                }
            }
        }

        // PUSH: First, push any unsynced local sources to cloud when writable.

        if !can_push_to_cloud {
            info!(
                vault_id = %vault.id,
                name = %vault.name,
                "Skipping push for read-only cloud vault; pull remains enabled"
            );
        }

        let unsynced_sources = {
            let manager_guard = state.vault_manager.lock().unwrap();
            let manager = manager_guard
                .as_ref()
                .ok_or("Vault manager not initialized")?;
            if let Ok(db) = manager.get_vault_db(&vault.id) {
                if let Ok(db_guard) = db.lock() {
                    db_guard
                        .get_sources()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|s| {
                            !s.is_cloud_source
                                && !s.synced_to_cloud
                                && s.chunk_count > 0
                                && s.status != "indexing"
                        })
                        .collect::<Vec<_>>()
                } else {
                    vec![]
                }
            } else {
                vec![]
            }
        };

        if can_push_to_cloud {
            for source in unsynced_sources {
                debug!(vault_id = %vault.id, source_id = %source.id, "Pushing unsynced source to cloud");
                match push_source_to_cloud_internal(
                    handle.clone(),
                    state,
                    vault.id.clone(),
                    source.id.clone(),
                )
                .await
                {
                    Ok(count) => {
                        debug!(vault_id = %vault.id, source_id = %source.id, chunks = count, "Pushed source to cloud");
                    }
                    Err(e) => {
                        warn!(vault_id = %vault.id, source_id = %source.id, error = %e, "Failed to push source to cloud");
                        source_push_failed_count += 1;
                        if first_source_push_error.is_none() {
                            first_source_push_error = Some(e);
                        }
                    }
                }
            }
        } else if !unsynced_sources.is_empty() {
            source_push_skipped_read_only_count += unsynced_sources.len();
        }

        // PULL: Schedule heavy vault chunk hydration only if user opted in.
        if vault_content_sync_enabled {
            if schedule_vault_chunk_sync(handle.clone(), vault.id.clone(), source) {
                debug!(vault_id = %vault.id, "Scheduled background vault chunk sync");
            } else {
                debug!(vault_id = %vault.id, "Vault chunk sync already in flight; skipping re-schedule");
            }
        } else {
            debug!(vault_id = %vault.id, "Skipping vault chunk sync; vault content sync is disabled");
        }
    }

    // =========================================================================
    // User Data Sync (accounts, notes)
    // =========================================================================
    // NOTE: We CANNOT skip HTTP user-data sync for writable users even when WebSocket is active because
    // the server's WebSocket only broadcasts mutations to other clients - it does NOT
    // persist them to the database. The HTTP endpoint is the only way data gets saved.
    //
    // To follow Linear's pattern properly, we would need to implement server-side
    // persistence for WebSocket mutations (see TODO in server/src/realtime.rs).
    // Until then, HTTP sync must always run for user data.
    //
    // WebSocket is currently only useful for:
    // - Real-time updates between multiple devices (broadcasting)
    // - Optimistic UI updates before HTTP sync completes
    // Decide between realtime-driven sync vs HTTP fallback.
    let realtime_authenticated =
        if let Some(rt) = handle.try_state::<crate::realtime::RealtimeState>() {
            matches!(
                rt.get_status().await,
                crate::realtime::ConnectionStatus::Authenticated
            )
        } else {
            false
        };

    let (local_seq, user_data_sync_version) = {
        let db_guard = state
            .session_db
            .lock()
            .map_err(|e| format!("Failed to lock session db: {}", e))?;
        let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
        (
            session_db.get_realtime_last_server_seq().unwrap_or(0),
            session_db.get_user_data_sync_version().unwrap_or(0),
        )
    };

    // Push local deltas (persistence) and ensure first-run snapshot is keyed off
    // user-data sync state, not realtime cursor state.
    let _ = is_background_sync;
    let force_snapshot_user_data = matches!(source, SyncTriggerSource::Manual);

    if force_snapshot_user_data || user_data_sync_version == 0 {
        // Snapshot bootstrap (accounts/notes/sessions/etc.)
        if let Err(e) =
            snapshot_pull_user_data_internal(&handle, state, &client, &access_token).await
        {
            warn!(error = %e, "Snapshot user-data pull failed");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        // Vault terms snapshot (for primary active vault)
        let primary_vault_id = {
            state
                .vault_manager
                .lock()
                .ok()
                .and_then(|guard| {
                    guard
                        .as_ref()
                        .and_then(|manager| manager.get_workspace_config().ok())
                })
                .and_then(|config| config.active_vaults.first().map(|v| v.vault_id.clone()))
        };
        if let Some(vault_id) = primary_vault_id {
            let _ = sync_org_terms_internal(&handle, &client, &access_token, &vault_id).await;
        }

        // After bootstrap, immediately push local deltas (e.g., local-only accounts
        // created before first sync) so cloud/Postgres converges without waiting for
        // the next background cycle.
        if let Err(e) = sync_user_data_internal(
            &handle,
            state,
            &client,
            &access_token,
            has_any_writable_cloud_vault,
        )
        .await
        {
            warn!(error = %e, "Failed to sync local user data after snapshot bootstrap");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        if let Err(e) =
            incremental_pull_user_data_internal(&handle, state, &client, &access_token).await
        {
            warn!(error = %e, "Failed to run incremental user-data pull after bootstrap push");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        if let Err(e) = flush_realtime_queue_via_http_internal(
            &handle,
            state,
            &client,
            &access_token,
            has_any_writable_cloud_vault,
        )
        .await
        {
            warn!(error = %e, "Failed to replay realtime queue via HTTP fallback after snapshot bootstrap");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        // Initialize server_seq cursor to head after snapshot if missing.
        if local_seq == 0 {
            if let Ok(head) = client.catchup_head(&access_token).await {
                let db_guard = state
                    .session_db
                    .lock()
                    .map_err(|e| format!("Failed to lock session db: {}", e))?;
                let session_db = db_guard.as_ref().ok_or("Session DB not initialized")?;
                let _ = session_db.set_realtime_last_server_seq(head.head_seq);
            }
        }
    } else {
        if let Err(e) = sync_user_data_internal(
            &handle,
            state,
            &client,
            &access_token,
            has_any_writable_cloud_vault,
        )
        .await
        {
            warn!(error = %e, "Failed to sync user data (push)");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        if let Err(e) =
            incremental_pull_user_data_internal(&handle, state, &client, &access_token).await
        {
            warn!(error = %e, "Failed to sync user data (incremental pull)");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        if let Err(e) = flush_realtime_queue_via_http_internal(
            &handle,
            state,
            &client,
            &access_token,
            has_any_writable_cloud_vault,
        )
        .await
        {
            warn!(error = %e, "Failed to replay realtime queue via HTTP fallback");
            if last_error.is_none() {
                last_error = Some(e);
            }
        }

        let skip_http_catchup = if realtime_authenticated {
            true
        } else {
            wait_for_realtime_auth_grace(&handle).await
        };

        if !skip_http_catchup {
            if let Err(e) = http_catchup_apply_all(&handle, state, &client, &access_token).await {
                warn!(error = %e, "HTTP catch-up failed");
                if last_error.is_none() {
                    last_error = Some(e);
                }
            }
        } else {
            debug!(
                source = source.as_str(),
                "Skipping HTTP catch-up because realtime is authenticated"
            );
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    if last_error.is_none()
        && (source_push_failed_count > 0 || source_push_skipped_read_only_count > 0)
    {
        if source_push_failed_count > 0 {
            let base_message = format!(
                "{} source upload{} failed",
                source_push_failed_count,
                if source_push_failed_count == 1 {
                    ""
                } else {
                    "s"
                }
            );
            last_error = Some(match first_source_push_error {
                Some(first) => format!("{} (first error: {})", base_message, first),
                None => base_message,
            });
        } else {
            last_error = Some(format!(
                "{} source upload{} skipped (read-only workspace permission)",
                source_push_skipped_read_only_count,
                if source_push_skipped_read_only_count == 1 {
                    ""
                } else {
                    "s"
                }
            ));
        }
    }

    sync_state.last_synced_at.store(now, Ordering::Relaxed);
    sync_state.is_syncing.store(false, Ordering::Relaxed);
    *sync_state.last_error.lock().unwrap() = last_error.clone();

    // Persist last_synced_at to workspace config
    if let Ok(manager_guard) = state.vault_manager.lock() {
        if let Some(manager) = manager_guard.as_ref() {
            if let Ok(mut settings) = manager.get_sync_settings() {
                settings.last_synced_at = now;
                let _ = manager.update_sync_settings(settings);
            }
        }
    }

    let _ = handle.emit(
        "sync-completed",
        serde_json::json!({
            "chunks_inserted": total_inserted,
            "chunks_deleted": total_deleted,
            "source": source.as_str(),
        }),
    );

    let background_sync_enabled = handle
        .try_state::<SyncManagerState>()
        .map(|s| s.background_sync_enabled.load(Ordering::Relaxed))
        .unwrap_or(false);

    let calendar_sync_enabled = handle
        .try_state::<SyncManagerState>()
        .map(|s| s.calendar_sync_enabled.load(Ordering::Relaxed))
        .unwrap_or_else(crate::db_config::default_calendar_sync_enabled);

    // Count syncable vaults and remaining pending sources for active workspace vaults only.
    let (syncable_vault_count, pending_source_count) = {
        let manager_guard = state.vault_manager.lock().unwrap();
        if let Some(manager) = manager_guard.as_ref() {
            let active_vault_ids = manager
                .get_workspace_config()
                .ok()
                .map(|config| {
                    config
                        .active_vaults
                        .into_iter()
                        .map(|vault| vault.vault_id)
                        .collect::<std::collections::HashSet<_>>()
                })
                .unwrap_or_default();

            let vaults = manager
                .list_vaults()
                .unwrap_or_default()
                .into_iter()
                .filter(|vault| active_vault_ids.contains(&vault.id))
                .collect::<Vec<_>>();
            let syncable_count = vaults.len();

            let mut pending_count = 0usize;
            for vault in vaults.iter() {
                if let Ok(db) = manager.get_vault_db(&vault.id) {
                    if let Ok(db_guard) = db.lock() {
                        let sources = db_guard.get_sources().unwrap_or_default();
                        pending_count += sources
                            .iter()
                            .filter(|s| {
                                !s.is_cloud_source
                                    && !s.synced_to_cloud
                                    && s.chunk_count > 0
                                    && s.status != "indexing"
                            })
                            .count();
                    }
                }
            }

            (syncable_count, pending_count)
        } else {
            (0, 0)
        }
    };

    Ok(SyncManagerStatus {
        is_syncing: false,
        is_content_syncing: handle
            .try_state::<SyncManagerState>()
            .map(|s| s.is_content_syncing.load(Ordering::Relaxed))
            .unwrap_or(false),
        last_synced_at: now,
        last_error,
        background_sync_enabled,
        calendar_sync_enabled,
        vault_content_sync_enabled: handle
            .try_state::<SyncManagerState>()
            .map(|s| s.vault_content_sync_enabled.load(Ordering::Relaxed))
            .unwrap_or(false),
        syncable_vault_count,
        pending_source_count,
        active_vault_chunk_syncs: handle
            .try_state::<SyncManagerState>()
            .and_then(|s| {
                s.inflight_vault_chunk_syncs
                    .lock()
                    .ok()
                    .map(|set| set.len())
            })
            .unwrap_or(0),
    })
}

/// Start background sync (called at app startup)
///
/// Background sync follows Linear's pattern:
/// - Vault chunks still sync via HTTP (WebSocket doesn't handle large embeddings)
/// - User-data (accounts, notes) skips HTTP when WebSocket is active
pub fn start_background_sync(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        info!("Background sync task started");

        // Wait for app to initialize (reduced from 10s to 3s for faster initial sync)
        tokio::time::sleep(tokio::time::Duration::from_secs(3)).await;

        loop {
            // Check if background sync is enabled
            let sync_enabled = handle
                .try_state::<SyncManagerState>()
                .map(|s| s.background_sync_enabled.load(Ordering::Relaxed))
                .unwrap_or(false);

            if sync_enabled {
                // Clone the gate Arc so it outlives the try_state borrow.
                // Acquire background write gate so bulk sync doesn't overlap
                // with calendar sync or other heavy writers.
                let gate = handle
                    .try_state::<crate::AppState>()
                    .map(|s| s.background_write_gate.clone());
                let _gate_guard = if let Some(ref g) = gate {
                    Some(g.lock().await)
                } else {
                    None
                };

                if let Some(state) = handle.try_state::<crate::AppState>() {
                    if let Err(error) =
                        flush_pending_org_user_name_updates_internal(&handle, &state, 100).await
                    {
                        debug!(error = %error, "Failed to flush pending org user name mutations");
                    }
                }

                // Try to sync, ignoring errors
                // is_background_sync=true means skip user-data HTTP when WebSocket is active
                if let Some(state) = handle.try_state::<crate::AppState>() {
                    match trigger_sync_internal(
                        handle.clone(),
                        &state,
                        true,
                        SyncTriggerSource::Background,
                    )
                    .await
                    {
                        Ok(_) => debug!("Background sync completed"),
                        Err(e) => debug!(error = %e, "Background sync skipped"),
                    }
                }

                drop(_gate_guard);
            } else {
                debug!("Background sync disabled, skipping");
            }

            // Sleep 5 minutes
            tokio::time::sleep(tokio::time::Duration::from_secs(300)).await;
        }
    });
}

// ============================================================================
// Beta Admin Commands
// ============================================================================

/// Beta user info for the UI
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BetaUserInfo {
    pub id: String,
    pub email: String,
    pub access_status: String,
    pub access_source: String,
    pub access_expires_at: Option<i64>,
    pub beta_invite_sent_at: Option<i64>,
    pub blocked: bool,
    pub created_at: i64,
    pub last_login_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct BetaUsersApiResponse {
    users: Vec<BetaUserInfo>,
}

#[derive(Debug, Deserialize)]
struct SuperAdminCheckResponse {
    is_super_admin: bool,
}

#[derive(Debug, Deserialize)]
struct AdminApiResponse {
    #[allow(dead_code)]
    success: bool,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgUserNameMutationStatus {
    pub email: String,
    pub desired_name: String,
    pub status: String,
    pub retry_count: i64,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalFirstMutationResponse {
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BugReport {
    pub id: i64,
    pub title: String,
    pub description: String,
    pub severity: String,
    pub status: String,
    pub app_version: Option<String>,
    pub context: Option<String>,
    pub created_by: String,
    pub created_at: i64,
}

#[derive(Debug, Deserialize)]
struct BugReportsApiResponse {
    bugs: Vec<BugReport>,
}

#[derive(Debug, Serialize)]
struct SubmitBugRequest {
    title: String,
    description: String,
    severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BugStatusUpdateResponse {
    #[allow(dead_code)]
    success: bool,
    message: String,
}

/// Check if the current user is a super admin
#[tauri::command]
pub async fn check_super_admin(handle: tauri::AppHandle) -> Result<bool, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/check", client.config.server_url);

    let response = client
        .http_client
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to check admin status: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Admin status check failed with status {}",
            response.status()
        ));
    }

    let resp: SuperAdminCheckResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.is_super_admin)
}

/// List all beta users (super admin only)
#[tauri::command]
pub async fn list_beta_users(handle: tauri::AppHandle) -> Result<Vec<BetaUserInfo>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/users", client.config.server_url);

    let response = client
        .http_client
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to list beta users: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to list beta users: {} - {}", status, text));
    }

    let resp: BetaUsersApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.users)
}

/// Grant beta access to a user (super admin only)
#[tauri::command]
pub async fn grant_beta_access(
    handle: tauri::AppHandle,
    email: String,
    expires_at: Option<i64>,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/grant", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "expires_at": expires_at,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to grant beta access: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to grant beta access: {} - {}",
            status, text
        ));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Add a user to an organization (org admin only)
#[tauri::command]
pub async fn add_org_user(
    handle: tauri::AppHandle,
    email: String,
    org_id: String,
    can_write: bool,
    can_admin: bool,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/users", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "org_id": org_id,
        "can_write": can_write,
        "can_admin": can_admin,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to add org user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to add org user: {} - {}", status, text));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Remove a user from an organization (org admin only)
#[tauri::command]
pub async fn remove_org_user(
    handle: tauri::AppHandle,
    email: String,
    org_id: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/users", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "org_id": org_id,
    });

    let response = client
        .http_client
        .delete(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to remove org user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to remove org user: {} - {}", status, text));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Add a user to a workspace vault (vault admin only)
#[tauri::command]
pub async fn add_vault_user(
    handle: tauri::AppHandle,
    email: String,
    vault_id: String,
    can_write: bool,
    can_admin: bool,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!(
        "{}/api/sync/vault/{}/members",
        client.config.server_url, vault_id
    );

    let body = serde_json::json!({
        "email": email,
        "can_write": can_write,
        "can_admin": can_admin,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to add vault user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to add vault user: {} - {}", status, text));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Remove a user from a workspace vault (vault admin only)
#[tauri::command]
pub async fn remove_vault_user(
    handle: tauri::AppHandle,
    email: String,
    vault_id: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!(
        "{}/api/sync/vault/{}/members",
        client.config.server_url, vault_id
    );

    let body = serde_json::json!({
        "email": email,
    });

    let response = client
        .http_client
        .delete(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to remove vault user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to remove vault user: {} - {}",
            status, text
        ));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

async fn update_vault_user_name_remote(
    handle: &tauri::AppHandle,
    email: &str,
    vault_id: &str,
    name: &str,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!(
        "{}/api/sync/vault/{}/members/name",
        client.config.server_url, vault_id
    );

    let body = serde_json::json!({
        "email": email,
        "name": name,
    });

    let response = client
        .http_client
        .put(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to update workspace user name: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to update workspace user name: {} - {}",
            status, text
        ));
    }

    match response.json::<AdminApiResponse>().await {
        Ok(resp) => Ok(resp.message),
        Err(_) => Ok("Updated workspace user name".to_string()),
    }
}

#[tauri::command]
pub fn get_vault_user_name_mutation_statuses(
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
) -> Result<Vec<OrgUserNameMutationStatus>, String> {
    let session_db = get_session_db(&state)?;
    let items = session_db
        .list_org_user_name_mutations_for_org(&vault_id)
        .map_err(|e| e.to_string())?;

    Ok(items
        .into_iter()
        .map(|item| OrgUserNameMutationStatus {
            email: item.email,
            desired_name: item.desired_name,
            status: item.status,
            retry_count: item.retry_count,
            last_error: item.last_error,
            updated_at: item.updated_at,
        })
        .collect())
}

#[tauri::command]
pub async fn retry_vault_user_name_update(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
    email: String,
) -> Result<LocalFirstMutationResponse, String> {
    let normalized_email = email.trim().to_lowercase();
    let session_db = get_session_db(&state)?;
    let mutation = session_db
        .get_org_user_name_mutation(&vault_id, &normalized_email)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No queued rename found for this member".to_string())?;

    let now = chrono::Utc::now().timestamp();
    session_db
        .mark_org_user_name_mutation_pending(&vault_id, &normalized_email, None, now)
        .map_err(|e| e.to_string())?;

    let _ = handle.emit(
        "vault-user-name-mutations-updated",
        serde_json::json!({ "vault_id": vault_id }),
    );

    match update_vault_user_name_remote(
        &handle,
        &normalized_email,
        &mutation.org_id,
        &mutation.desired_name,
    )
    .await
    {
        Ok(message) => {
            session_db
                .delete_org_user_name_mutation(&mutation.org_id, &normalized_email)
                .map_err(|e| e.to_string())?;
            crate::sync_events::emit_event_all_windows(
                &handle,
                "vault-users-updated",
                mutation.org_id.clone(),
            );
            let _ = handle.emit(
                "vault-user-name-mutations-updated",
                serde_json::json!({ "vault_id": mutation.org_id }),
            );
            Ok(LocalFirstMutationResponse {
                status: "sent".to_string(),
                message,
            })
        }
        Err(error) => {
            if is_permanent_org_user_name_error(&error) {
                session_db
                    .mark_org_user_name_mutation_failed(
                        &mutation.org_id,
                        &normalized_email,
                        &error,
                        now,
                    )
                    .map_err(|e| e.to_string())?;
            } else {
                session_db
                    .mark_org_user_name_mutation_pending(
                        &mutation.org_id,
                        &normalized_email,
                        Some(&error),
                        now,
                    )
                    .map_err(|e| e.to_string())?;
            }
            let _ = handle.emit(
                "vault-user-name-mutations-updated",
                serde_json::json!({ "vault_id": mutation.org_id }),
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub fn discard_vault_user_name_update(
    state: tauri::State<'_, crate::AppState>,
    vault_id: String,
    email: String,
) -> Result<(), String> {
    let normalized_email = email.trim().to_lowercase();
    let session_db = get_session_db(&state)?;
    session_db
        .delete_org_user_name_mutation(&vault_id, &normalized_email)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_vault_user_name_local_first(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    email: String,
    vault_id: String,
    name: String,
) -> Result<LocalFirstMutationResponse, String> {
    let normalized_email = email.trim().to_lowercase();
    let normalized_name = name.trim().to_string();

    if normalized_email.is_empty() || normalized_name.is_empty() {
        return Err("Email and name are required".to_string());
    }

    let session_db = get_session_db(&state)?;
    let now = chrono::Utc::now().timestamp();

    session_db
        .upsert_org_user_name_mutation(&vault_id, &normalized_email, &normalized_name, now)
        .map_err(|e| e.to_string())?;

    let _ = handle.emit(
        "vault-user-name-mutations-updated",
        serde_json::json!({ "vault_id": vault_id }),
    );

    match update_vault_user_name_remote(&handle, &normalized_email, &vault_id, &normalized_name)
        .await
    {
        Ok(message) => {
            session_db
                .delete_org_user_name_mutation(&vault_id, &normalized_email)
                .map_err(|e| e.to_string())?;
            crate::sync_events::emit_event_all_windows(
                &handle,
                "vault-users-updated",
                vault_id.clone(),
            );
            let _ = handle.emit(
                "vault-user-name-mutations-updated",
                serde_json::json!({ "vault_id": vault_id }),
            );
            Ok(LocalFirstMutationResponse {
                status: "sent".to_string(),
                message,
            })
        }
        Err(error) => {
            if is_permanent_org_user_name_error(&error) {
                session_db
                    .mark_org_user_name_mutation_failed(&vault_id, &normalized_email, &error, now)
                    .map_err(|e| e.to_string())?;
                let _ = handle.emit(
                    "vault-user-name-mutations-updated",
                    serde_json::json!({ "vault_id": vault_id }),
                );
                return Err(error);
            }

            session_db
                .mark_org_user_name_mutation_pending(
                    &vault_id,
                    &normalized_email,
                    Some(&error),
                    now,
                )
                .map_err(|e| e.to_string())?;

            let _ = handle.emit(
                "vault-user-name-mutations-updated",
                serde_json::json!({ "vault_id": vault_id }),
            );

            Ok(LocalFirstMutationResponse {
                status: "queued".to_string(),
                message: "Saved locally. Will sync when connection is available.".to_string(),
            })
        }
    }
}

/// Send a workspace invite (vault-scoped; currently direct add with optional messaging handled server-side)
#[tauri::command]
pub async fn send_vault_invite(
    handle: tauri::AppHandle,
    email: String,
    vault_id: String,
    can_write: bool,
    can_admin: bool,
    custom_message: Option<String>,
    custom_subject: Option<String>,
) -> Result<String, String> {
    let _ = (custom_message, custom_subject);

    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!(
        "{}/api/sync/vault/{}/members/invite",
        client.config.server_url, vault_id
    );

    let body = serde_json::json!({
        "email": email,
        "can_write": can_write,
        "can_admin": can_admin,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to send vault invite: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to send vault invite: {} - {}",
            status, text
        ));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

fn is_permanent_org_user_name_error(error_message: &str) -> bool {
    let normalized = error_message.to_ascii_lowercase();
    normalized.contains(": 400")
        || normalized.contains(": 403")
        || normalized.contains(": 404")
        || normalized.contains(": 405")
        || normalized.contains("invalid_request")
        || normalized.contains("forbidden")
        || normalized.contains("not found")
        || normalized.contains("not a member")
}

fn get_session_db(state: &crate::AppState) -> Result<crate::sessions::SessionDB, String> {
    let db_guard = state.session_db.lock().map_err(|e| e.to_string())?;
    db_guard
        .as_ref()
        .cloned()
        .ok_or_else(|| "Session DB not initialized".to_string())
}

async fn update_org_user_name_remote(
    handle: &tauri::AppHandle,
    email: &str,
    org_id: &str,
    name: &str,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/users/name", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "org_id": org_id,
        "name": name,
    });

    let response = client
        .http_client
        .put(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to update workspace user name: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to update workspace user name: {} - {}",
            status, text
        ));
    }

    match response.json::<AdminApiResponse>().await {
        Ok(resp) => Ok(resp.message),
        Err(_) => Ok("Updated organization user name".to_string()),
    }
}

async fn flush_pending_org_user_name_updates_internal(
    handle: &tauri::AppHandle,
    state: &crate::AppState,
    max_items: usize,
) -> Result<usize, String> {
    let session_db = get_session_db(state)?;
    let pending = session_db
        .list_pending_org_user_name_mutations(max_items)
        .map_err(|e| e.to_string())?;

    if pending.is_empty() {
        return Ok(0);
    }

    let now = chrono::Utc::now().timestamp();
    let mut success_count = 0usize;
    let mut changed_orgs: HashSet<String> = HashSet::new();

    for mutation in pending {
        match update_org_user_name_remote(
            handle,
            &mutation.email,
            &mutation.org_id,
            &mutation.desired_name,
        )
        .await
        {
            Ok(_) => {
                session_db
                    .delete_org_user_name_mutation(&mutation.org_id, &mutation.email)
                    .map_err(|e| e.to_string())?;
                success_count += 1;
                changed_orgs.insert(mutation.org_id.clone());
            }
            Err(error) => {
                if is_permanent_org_user_name_error(&error) {
                    session_db
                        .mark_org_user_name_mutation_failed(
                            &mutation.org_id,
                            &mutation.email,
                            &error,
                            now,
                        )
                        .map_err(|e| e.to_string())?;
                } else {
                    session_db
                        .mark_org_user_name_mutation_pending(
                            &mutation.org_id,
                            &mutation.email,
                            Some(&error),
                            now,
                        )
                        .map_err(|e| e.to_string())?;
                }
                changed_orgs.insert(mutation.org_id.clone());
            }
        }
    }

    for org_id in changed_orgs {
        crate::sync_events::emit_event_all_windows(handle, "org-users-updated", org_id.clone());
        let _ = handle.emit(
            "org-user-name-mutations-updated",
            serde_json::json!({ "org_id": org_id }),
        );
    }

    Ok(success_count)
}

#[tauri::command]
pub fn get_org_user_name_mutation_statuses(
    state: tauri::State<'_, crate::AppState>,
    org_id: String,
) -> Result<Vec<OrgUserNameMutationStatus>, String> {
    let session_db = get_session_db(&state)?;
    let items = session_db
        .list_org_user_name_mutations_for_org(&org_id)
        .map_err(|e| e.to_string())?;

    Ok(items
        .into_iter()
        .map(|item| OrgUserNameMutationStatus {
            email: item.email,
            desired_name: item.desired_name,
            status: item.status,
            retry_count: item.retry_count,
            last_error: item.last_error,
            updated_at: item.updated_at,
        })
        .collect())
}

#[tauri::command]
pub async fn flush_pending_org_user_name_updates(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<usize, String> {
    flush_pending_org_user_name_updates_internal(&handle, &state, 100).await
}

#[tauri::command]
pub async fn retry_org_user_name_update(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    org_id: String,
    email: String,
) -> Result<LocalFirstMutationResponse, String> {
    let normalized_email = email.trim().to_lowercase();
    let session_db = get_session_db(&state)?;
    let mutation = session_db
        .get_org_user_name_mutation(&org_id, &normalized_email)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No queued rename found for this member".to_string())?;

    let now = chrono::Utc::now().timestamp();
    session_db
        .mark_org_user_name_mutation_pending(&org_id, &normalized_email, None, now)
        .map_err(|e| e.to_string())?;

    let _ = handle.emit(
        "org-user-name-mutations-updated",
        serde_json::json!({ "org_id": org_id }),
    );

    match update_org_user_name_remote(
        &handle,
        &normalized_email,
        &mutation.org_id,
        &mutation.desired_name,
    )
    .await
    {
        Ok(message) => {
            session_db
                .delete_org_user_name_mutation(&mutation.org_id, &normalized_email)
                .map_err(|e| e.to_string())?;
            crate::sync_events::emit_event_all_windows(
                &handle,
                "org-users-updated",
                mutation.org_id.clone(),
            );
            let _ = handle.emit(
                "org-user-name-mutations-updated",
                serde_json::json!({ "org_id": mutation.org_id }),
            );
            Ok(LocalFirstMutationResponse {
                status: "sent".to_string(),
                message,
            })
        }
        Err(error) => {
            if is_permanent_org_user_name_error(&error) {
                session_db
                    .mark_org_user_name_mutation_failed(
                        &mutation.org_id,
                        &normalized_email,
                        &error,
                        now,
                    )
                    .map_err(|e| e.to_string())?;
            } else {
                session_db
                    .mark_org_user_name_mutation_pending(
                        &mutation.org_id,
                        &normalized_email,
                        Some(&error),
                        now,
                    )
                    .map_err(|e| e.to_string())?;
            }
            let _ = handle.emit(
                "org-user-name-mutations-updated",
                serde_json::json!({ "org_id": mutation.org_id }),
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub fn discard_org_user_name_update(
    state: tauri::State<'_, crate::AppState>,
    org_id: String,
    email: String,
) -> Result<(), String> {
    let normalized_email = email.trim().to_lowercase();
    let session_db = get_session_db(&state)?;
    session_db
        .delete_org_user_name_mutation(&org_id, &normalized_email)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_org_user_name_local_first(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    email: String,
    org_id: String,
    name: String,
) -> Result<LocalFirstMutationResponse, String> {
    let normalized_email = email.trim().to_lowercase();
    let normalized_name = name.trim().to_string();

    if normalized_email.is_empty() || normalized_name.is_empty() {
        return Err("Email and name are required".to_string());
    }

    let session_db = get_session_db(&state)?;
    let now = chrono::Utc::now().timestamp();

    session_db
        .upsert_org_user_name_mutation(&org_id, &normalized_email, &normalized_name, now)
        .map_err(|e| e.to_string())?;

    let _ = handle.emit(
        "org-user-name-mutations-updated",
        serde_json::json!({ "org_id": org_id }),
    );

    match update_org_user_name_remote(&handle, &normalized_email, &org_id, &normalized_name).await {
        Ok(message) => {
            session_db
                .delete_org_user_name_mutation(&org_id, &normalized_email)
                .map_err(|e| e.to_string())?;
            crate::sync_events::emit_event_all_windows(
                &handle,
                "org-users-updated",
                org_id.clone(),
            );
            let _ = handle.emit(
                "org-user-name-mutations-updated",
                serde_json::json!({ "org_id": org_id }),
            );
            Ok(LocalFirstMutationResponse {
                status: "sent".to_string(),
                message,
            })
        }
        Err(error) => {
            if is_permanent_org_user_name_error(&error) {
                session_db
                    .mark_org_user_name_mutation_failed(&org_id, &normalized_email, &error, now)
                    .map_err(|e| e.to_string())?;
                let _ = handle.emit(
                    "org-user-name-mutations-updated",
                    serde_json::json!({ "org_id": org_id }),
                );
                return Err(error);
            }

            session_db
                .mark_org_user_name_mutation_pending(&org_id, &normalized_email, Some(&error), now)
                .map_err(|e| e.to_string())?;

            let _ = handle.emit(
                "org-user-name-mutations-updated",
                serde_json::json!({ "org_id": org_id }),
            );

            Ok(LocalFirstMutationResponse {
                status: "queued".to_string(),
                message: "Saved locally. Will sync when connection is available.".to_string(),
            })
        }
    }
}

/// Update a user's display name in an organization (org admin only)
#[tauri::command]
pub async fn update_org_user_name(
    handle: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    email: String,
    org_id: String,
    name: String,
) -> Result<String, String> {
    let result = update_org_user_name_local_first(handle, state, email, org_id, name).await?;
    match result.status.as_str() {
        "sent" => Ok(result.message),
        _ => Ok("Saved locally. Will sync when connection is available.".to_string()),
    }
}

/// Send a beta invite email to a user (grants beta access + sends download link email)
#[tauri::command]
pub async fn send_beta_invite(
    handle: tauri::AppHandle,
    email: String,
    expires_in_days: Option<i64>,
    custom_message: Option<String>,
    custom_subject: Option<String>,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/email/send-beta-invite", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "expires_in_days": expires_in_days,
        "custom_message": custom_message,
        "custom_subject": custom_subject,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to send beta invite: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to send beta invite: {} - {}", status, text));
    }

    #[derive(serde::Deserialize)]
    struct EmailResponse {
        success: bool,
        message: String,
    }

    let resp: EmailResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    if !resp.success {
        return Err(resp.message);
    }

    Ok(resp.message)
}

/// Send an organization invite email to a user (org admin only)
#[tauri::command]
pub async fn send_org_invite(
    handle: tauri::AppHandle,
    email: String,
    org_id: String,
    can_write: bool,
    can_admin: bool,
    custom_message: Option<String>,
    custom_subject: Option<String>,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/email/send-org-invite", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
        "org_id": org_id,
        "can_write": can_write,
        "can_admin": can_admin,
        "custom_message": custom_message,
        "custom_subject": custom_subject,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to send org invite: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to send org invite: {} - {}", status, text));
    }

    #[derive(serde::Deserialize)]
    struct EmailResponse {
        success: bool,
        message: String,
    }

    let resp: EmailResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    if !resp.success {
        return Err(resp.message);
    }

    Ok(resp.message)
}

/// Revoke beta access from a user (super admin only)
#[tauri::command]
pub async fn revoke_beta_access(handle: tauri::AppHandle, email: String) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/revoke", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to revoke beta access: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to revoke beta access: {} - {}",
            status, text
        ));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Block a user (super admin only)
#[tauri::command]
pub async fn block_user(handle: tauri::AppHandle, email: String) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/block", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to block user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to block user: {} - {}", status, text));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

/// Unblock a user (super admin only)
#[tauri::command]
pub async fn unblock_user(handle: tauri::AppHandle, email: String) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/beta/unblock", client.config.server_url);

    let body = serde_json::json!({
        "email": email,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Failed to unblock user: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to unblock user: {} - {}", status, text));
    }

    let resp: AdminApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}

// ============================================================================
// Bug Reporting Commands
// ============================================================================

/// Submit a bug report from the client
#[tauri::command]
pub async fn submit_bug_report(
    handle: tauri::AppHandle,
    title: String,
    description: String,
    severity: Option<String>,
    app_version: Option<String>,
    context: Option<String>,
) -> Result<(), String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/bugs/report", client.config.server_url);

    let payload = SubmitBugRequest {
        title,
        description,
        severity: severity.unwrap_or_else(|| "medium".to_string()),
        app_version,
        context,
    };

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to submit bug report: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to submit bug report: {} - {}",
            status, text
        ));
    }

    Ok(())
}

/// List bug reports (super admin only)
#[tauri::command]
pub async fn list_bug_reports(
    handle: tauri::AppHandle,
    status: Option<String>,
) -> Result<Vec<BugReport>, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!("{}/api/admin/bugs", client.config.server_url);

    let mut request = client
        .http_client
        .get(&url)
        .bearer_auth(&access_token)
        .query(&[("limit", "200")]);

    if let Some(status) = &status {
        request = request.query(&[("status", status)]);
    }

    let response = request
        .send()
        .await
        .map_err(|e| format!("Failed to list bug reports: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Failed to list bug reports: {} - {}", status, text));
    }

    let resp: BugReportsApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.bugs)
}

/// Update bug status (super admin only)
#[tauri::command]
pub async fn update_bug_status(
    handle: tauri::AppHandle,
    bug_id: i64,
    status: String,
) -> Result<String, String> {
    let access_token = CloudSyncClient::get_valid_access_token(&handle)
        .await
        .map_err(|e| e.to_string())?;

    let client = CloudSyncClient::new(SyncConfig::default());
    let url = format!(
        "{}/api/admin/bugs/{}/status",
        client.config.server_url, bug_id
    );

    let payload = serde_json::json!({
        "status": status,
    });

    let response = client
        .http_client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to update bug status: {}", e))?;

    if !response.status().is_success() {
        let status_code = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "Failed to update bug status: {} - {}",
            status_code, text
        ));
    }

    let resp: BugStatusUpdateResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse response: {}", e))?;

    Ok(resp.message)
}
