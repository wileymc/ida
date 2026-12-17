use aws_credential_types::Credentials;
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{Method, Request},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use base64::Engine;
use chrono::Datelike;
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use tracing::{debug, info, warn};
use url::Url;
use uuid::Uuid;

use crate::auth::{can_read_org, AuthError, AuthState, AuthenticatedUser};
use crate::db::{
    CheckChunksRequest, CheckChunksResponse, DocumentChunkUpload, PushUserDataRequest,
    SyncResponse, UserDataSync,
};
use ida_shared::types::WorkspaceNavigationConfig;
use ida_sync::{
    AccountCommentData, AccountCommentMutation, AccountData, AccountMutation, AccountNoteData,
    AccountNoteMutation, AccountPersonData, AccountPersonMutation, AccountStageTransitionData,
    AccountStageTransitionMutation, AccountTaskData, AccountTaskMutation, ChunkMutation,
    MutationAction, OrgAcronymsData, OrgAcronymsMutation, OrgVocabularyData, OrgVocabularyMutation,
    PersonData, PersonMutation, PinnedResourceData, PinnedResourceMutation, SessionData,
    SessionMutation, SessionNoteData, SessionNoteMutation, SessionPersonData,
    SessionPersonMutation, SourceData, SourceMutation, SyncMessage, TalkTrackData,
    TalkTrackMutation, TranscriptionData, TranscriptionMutation, VaultAccessChangeAction,
    VaultAccessChangedEvent, VaultData, VaultMutation,
};

#[derive(Debug, Deserialize)]
pub struct CatchUpQuery {
    #[serde(default)]
    pub since_seq: i64,
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct CatchUpBatchResponse {
    pub messages: Vec<String>,
    pub last_seq: i64,
    pub has_more: bool,
}

#[derive(Debug, Serialize)]
pub struct CatchUpHeadResponse {
    pub head_seq: i64,
}

// ============================================================================
// Vault-Centric Sync API
// ============================================================================
//
// The sync system is organized around VAULTS, not organizations.
// Each vault has a unique `vault_id` that is used for cloud storage.
//
// - Personal vaults: scoped by user email, only owner has access
// - Shared vaults: associated with an org_id, all org members can access
//
// API Endpoints:
// - GET  /api/sync/vaults                              - List vaults user can access
// - GET  /api/sync/vault/:vault_id                     - Pull chunks from a vault
// - POST /api/sync/vault/:vault_id                     - Push chunks to a vault
// - POST /api/sync/vault/:vault_id/check               - Check which chunks need upload (delta sync)
// - POST /api/sync/vault/:vault_id/register            - Register/update vault in cloud
// - DELETE /api/sync/vault/:vault_id/source/:source_id - Delete source from vault
// - GET  /api/sync/me                                  - Get current user info
// - GET  /api/sync/user-data                           - Pull user data (accounts, notes)
// - POST /api/sync/user-data                           - Push user data (accounts, notes)
// ============================================================================

/// Query parameters for pull endpoint
#[derive(Debug, Deserialize)]
pub struct PullQuery {
    /// Timestamp of last sync (0 for full sync)
    #[serde(default)]
    pub since: i64,
    /// Maximum number of chunks to return (default: 200, max: 500)
    #[serde(default)]
    pub limit: Option<i64>,
    /// Offset for pagination (default: 0)
    #[serde(default)]
    pub offset: Option<i64>,
}

/// Request body for pushing chunks
#[derive(Debug, Deserialize)]
pub struct PushChunksRequest {
    pub chunks: Vec<DocumentChunkUpload>,
}

/// Response for mutation operations
#[derive(Debug, Serialize)]
pub struct MutationResponse {
    pub success: bool,
    pub message: String,
    pub server_version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    pub affected_count: usize,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceNavigationConfigResponse {
    pub workspace_id: String,
    pub config: WorkspaceNavigationConfig,
    pub updated_at: Option<i64>,
}

/// GET /api/sync/vault/:vault_id/navigation - Return the effective navigation
/// for any user who can read the workspace. An absent row intentionally means
/// the full legacy/default navigation.
pub async fn get_workspace_navigation_config(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
) -> Result<Json<WorkspaceNavigationConfigResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|error| {
            warn!(error = %error, vault_id = %vault_id, "Failed to check workspace navigation access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate workspace permissions".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read this workspace".to_string(),
        });
    }

    let row: Option<(serde_json::Value, i64)> = sqlx::query_as(
        "SELECT config, updated_at FROM workspace_navigation_configs WHERE vault_id = $1",
    )
    .bind(&vault_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, vault_id = %vault_id, "Failed to load workspace navigation config");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to load workspace navigation".to_string(),
        }
    })?;

    let (config, updated_at) = match row {
        Some((value, updated_at)) => (
            serde_json::from_value::<WorkspaceNavigationConfig>(value)
                .unwrap_or_default()
                .normalized(),
            Some(updated_at),
        ),
        None => (WorkspaceNavigationConfig::default(), None),
    };

    Ok(Json(WorkspaceNavigationConfigResponse {
        workspace_id: vault_id,
        config,
        updated_at,
    }))
}

/// PUT /api/sync/vault/:vault_id/navigation - Replace navigation for a
/// workspace. Only workspace owners and admins may change this shared setting.
pub async fn update_workspace_navigation_config(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(config): Json<WorkspaceNavigationConfig>,
) -> Result<Json<WorkspaceNavigationConfigResponse>, AuthError> {
    let can_admin = state
        .db
        .can_admin_vault(&vault_id, &user.email)
        .await
        .map_err(|error| {
            warn!(error = %error, vault_id = %vault_id, "Failed to check workspace navigation admin access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate workspace permissions".to_string(),
            }
        })?;

    if !can_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access to reorder workspace tabs".to_string(),
        });
    }
    if config.enabled_tabs.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "At least one workspace tab must remain enabled".to_string(),
        });
    }
    if config
        .enabled_tabs
        .iter()
        .any(|tab| !ida_shared::types::WORKSPACE_NAV_TAB_IDS.contains(&tab.as_str()))
    {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Workspace navigation contains an unknown tab".to_string(),
        });
    }

    let normalized = config.normalized();
    let config_json = serde_json::to_value(&normalized).map_err(|error| AuthError {
        error: "invalid_request".to_string(),
        message: error.to_string(),
    })?;
    let updated_at = chrono::Utc::now().timestamp();
    sqlx::query(
        "INSERT INTO workspace_navigation_configs (vault_id, config, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (vault_id) DO UPDATE SET
            config = EXCLUDED.config,
            updated_at = EXCLUDED.updated_at",
    )
    .bind(&vault_id)
    .bind(config_json)
    .bind(updated_at)
    .execute(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, vault_id = %vault_id, "Failed to update workspace navigation config");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to update workspace navigation".to_string(),
        }
    })?;

    info!(
        actor = %user.email,
        vault_id = %vault_id,
        enabled_tabs = ?normalized.enabled_tabs,
        "Workspace admin updated workspace navigation"
    );

    Ok(Json(WorkspaceNavigationConfigResponse {
        workspace_id: vault_id,
        config: normalized,
        updated_at: Some(updated_at),
    }))
}

#[derive(Debug, Deserialize)]
pub struct FetchChunksRequest {
    pub chunk_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct ResolveAccountByDomainQuery {
    pub domain: String,
}

#[derive(Debug, Serialize)]
pub struct ResolveAccountByDomainResponse {
    pub account: Option<crate::db::CloudAccount>,
}

#[derive(Debug, Deserialize)]
pub struct ResolveAccountByRouteQuery {
    pub identifier: String,
}

#[derive(Debug, Serialize)]
pub struct ResolveAccountByRouteResponse {
    pub account: Option<crate::db::CloudAccount>,
}

#[derive(Debug, Serialize)]
pub struct FetchChunksResponse {
    pub chunks: Vec<crate::db::DocumentChunk>,
}

#[derive(Debug, Serialize)]
pub struct VaultSourceSummary {
    pub source_id: String,
    pub source_name: String,
    pub source_type: String,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

#[derive(Debug, Serialize)]
pub struct VaultSourcesResponse {
    pub sources: Vec<VaultSourceSummary>,
}

#[derive(Debug, Deserialize)]
pub struct VaultSourceChunksQuery {
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub offset: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct VaultSourceChunksResponse {
    pub chunks: Vec<crate::db::DocumentChunk>,
    pub total_chunks: i64,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
pub struct SearchVaultChunksRequest {
    pub embedding: Vec<f32>,
    #[serde(default = "default_search_limit")]
    pub limit: i64,
}

fn default_search_limit() -> i64 {
    10
}

#[derive(Debug, Serialize)]
pub struct VaultSearchResult {
    pub id: String,
    pub source_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: i32,
    pub url: Option<String>,
    pub source_type: Option<String>,
    pub source_name: Option<String>,
    pub source_url: Option<String>,
    pub score: f64,
}

#[derive(Debug, Serialize)]
pub struct SearchVaultChunksResponse {
    pub results: Vec<VaultSearchResult>,
}

#[derive(Debug, Deserialize)]
pub struct ImageUploadRequest {
    pub file_name: String,
    pub content_type: String,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
pub struct ImageDeleteRequest {
    pub urls: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct ImageResolveRequest {
    pub url: String,
}

#[derive(Debug, Serialize)]
pub struct ImageUploadResponse {
    pub url: String,
    pub key: String,
}

pub(crate) const MAX_PINNED_FILE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct ImageDeleteResponse {
    pub deleted_keys: Vec<String>,
}

fn signed_object_url_ttl() -> std::time::Duration {
    let seconds = std::env::var("PRIVATE_OBJECT_URL_TTL_SECONDS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(900)
        .clamp(60, 3600);
    std::time::Duration::from_secs(seconds)
}

async fn presign_private_object(
    client: &aws_sdk_s3::Client,
    bucket: &str,
    key: &str,
) -> Result<String, AuthError> {
    let config =
        PresigningConfig::expires_in(signed_object_url_ttl()).map_err(|error| AuthError {
            error: "storage_configuration_error".to_string(),
            message: format!("Failed to configure private object URL: {error}"),
        })?;
    let request = client
        .get_object()
        .bucket(bucket)
        .key(key)
        .presigned(config)
        .await
        .map_err(|error| AuthError {
            error: "signing_failed".to_string(),
            message: format!("Failed to sign private object URL: {error}"),
        })?;
    Ok(request.uri().to_string())
}

fn extension_from_content_type(content_type: &str) -> &'static str {
    match content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        _ => "bin",
    }
}

fn detect_raster_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(("image/png", "png"));
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(("image/gif", "gif"));
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && matches!(&bytes[8..12], b"avif" | b"avis") {
        return Some(("image/avif", "avif"));
    }
    None
}

fn safe_file_extension(file_name: &str, content_type: &str) -> String {
    let extension = file_name
        .rsplit_once('.')
        .map(|(_, extension)| extension)
        .filter(|extension| {
            !extension.is_empty()
                && extension.len() <= 12
                && extension
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric())
        })
        .map(|extension| extension.to_ascii_lowercase());

    extension.unwrap_or_else(|| extension_from_content_type(content_type).to_string())
}

fn safe_file_stem(file_name: &str) -> String {
    let stem = file_name
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(file_name);
    let sanitized = stem
        .chars()
        .take(60)
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                character
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();

    if sanitized.is_empty() {
        "file".to_string()
    } else {
        sanitized
    }
}

fn safe_content_disposition_filename(file_name: &str) -> String {
    let sanitized = file_name
        .chars()
        .take(120)
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | ' ') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();

    if sanitized.trim().is_empty() {
        "download".to_string()
    } else {
        sanitized
    }
}

fn extract_private_object_key(url: &str) -> Option<String> {
    let url_without_query = url.split('?').next().unwrap_or(url);
    let marker = "/workspace/";
    let marker_idx = url_without_query.find(marker)?;
    let start = marker_idx + 1;
    Some(url_without_query[start..].to_string())
}

fn private_object_reference(endpoint: &str, bucket: &str, key: &str) -> String {
    format!("{}/{}/{}", endpoint.trim_end_matches('/'), bucket, key)
}

/// POST /api/sync/vault/:vault_id/images/upload - Upload a private note image.
pub async fn upload_user_image(
    _user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<ImageUploadRequest>,
) -> Result<Json<ImageUploadResponse>, AuthError> {
    if !request.content_type.starts_with("image/") {
        return Err(AuthError {
            error: "invalid_content_type".to_string(),
            message: "Only image uploads are supported".to_string(),
        });
    }

    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&request.data_base64)
        .map_err(|_| AuthError {
            error: "invalid_image_data".to_string(),
            message: "Invalid image payload".to_string(),
        })?;

    const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
    if decoded.len() > MAX_IMAGE_BYTES {
        return Err(AuthError {
            error: "image_too_large".to_string(),
            message: "Image exceeds 8MB limit".to_string(),
        });
    }

    let (detected_content_type, ext) = detect_raster_image(&decoded).ok_or_else(|| AuthError {
        error: "invalid_image_data".to_string(),
        message: "Image contents are not a supported PNG, JPEG, GIF, WebP, or AVIF file"
            .to_string(),
    })?;
    if request.content_type.trim().to_ascii_lowercase() != detected_content_type {
        return Err(AuthError {
            error: "content_type_mismatch".to_string(),
            message: "Declared image type does not match the uploaded file".to_string(),
        });
    }

    let bucket = std::env::var("TIGRIS_BUCKET").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Image storage bucket is not configured".to_string(),
    })?;

    let endpoint = std::env::var("TIGRIS_ENDPOINT")
        .unwrap_or_else(|_| "https://fly.storage.tigris.dev".to_string());
    let access_key = std::env::var("TIGRIS_ACCESS_KEY_ID").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let secret_key = std::env::var("TIGRIS_SECRET_ACCESS_KEY").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let region = std::env::var("TIGRIS_REGION").unwrap_or_else(|_| "auto".to_string());

    let now = chrono::Utc::now();
    let object_key = format!(
        "workspace/{}/images/{}/{:02}/{}-{}.{}",
        vault_id,
        now.format("%Y"),
        now.month(),
        Uuid::now_v7(),
        request
            .file_name
            .chars()
            .take(40)
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>(),
        ext
    );

    let creds = Credentials::new(access_key, secret_key, None, None, "tigris");
    let shared_config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(aws_config::Region::new(region))
        .credentials_provider(creds)
        .load()
        .await;
    let s3_config = aws_sdk_s3::config::Builder::from(&shared_config)
        .endpoint_url(&endpoint)
        .force_path_style(true)
        .build();
    let s3_client = aws_sdk_s3::Client::from_conf(s3_config);

    s3_client
        .put_object()
        .bucket(&bucket)
        .key(&object_key)
        .content_type(detected_content_type)
        .content_disposition("inline")
        .body(ByteStream::from(decoded))
        .send()
        .await
        .map_err(|e| AuthError {
            error: "upload_failed".to_string(),
            message: format!("Failed to upload image: {}", e),
        })?;

    // Persist a stable private-object reference in note content. The client
    // resolves this reference to a short-lived signed URL whenever it renders
    // the note, so an expiring signature is never saved as the image identity.
    let image_url = private_object_reference(&endpoint, &bucket, &object_key);

    Ok(Json(ImageUploadResponse {
        url: image_url,
        key: object_key,
    }))
}

/// POST /api/sync/vault/:vault_id/images/resolve - Resolve a durable (or
/// previously expired) private workspace image or file URL to a fresh signed URL.
pub async fn resolve_user_image(
    _user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<ImageResolveRequest>,
) -> Result<Json<ImageUploadResponse>, AuthError> {
    let object_key = extract_private_object_key(&request.url).ok_or_else(|| AuthError {
        error: "invalid_image_url".to_string(),
        message: "Image URL is not a private workspace object".to_string(),
    })?;
    let allowed_prefix = format!("workspace/{}/images/", vault_id);
    let allowed_files_prefix = format!("workspace/{}/files/", vault_id);
    if !object_key.starts_with(&allowed_prefix) && !object_key.starts_with(&allowed_files_prefix) {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "Image does not belong to this workspace".to_string(),
        });
    }

    let bucket = std::env::var("TIGRIS_BUCKET").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Image storage bucket is not configured".to_string(),
    })?;
    let endpoint = std::env::var("TIGRIS_ENDPOINT")
        .unwrap_or_else(|_| "https://fly.storage.tigris.dev".to_string());
    let access_key = std::env::var("TIGRIS_ACCESS_KEY_ID").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let secret_key = std::env::var("TIGRIS_SECRET_ACCESS_KEY").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let region = std::env::var("TIGRIS_REGION").unwrap_or_else(|_| "auto".to_string());

    let creds = Credentials::new(access_key, secret_key, None, None, "tigris");
    let shared_config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(aws_config::Region::new(region))
        .credentials_provider(creds)
        .load()
        .await;
    let s3_config = aws_sdk_s3::config::Builder::from(&shared_config)
        .endpoint_url(&endpoint)
        .force_path_style(true)
        .build();
    let s3_client = aws_sdk_s3::Client::from_conf(s3_config);
    let signed_url = presign_private_object(&s3_client, &bucket, &object_key).await?;

    Ok(Json(ImageUploadResponse {
        url: signed_url,
        key: object_key,
    }))
}

/// POST /api/sync/vault/:vault_id/files/upload - Upload a private pinned file.
///
/// Objects are served as attachments so user-controlled file contents are never
/// interpreted as active content when a short-lived private URL is opened.
pub async fn upload_user_file(
    _user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<ImageUploadRequest>,
) -> Result<Json<ImageUploadResponse>, AuthError> {
    if request.file_name.trim().is_empty() {
        return Err(AuthError {
            error: "invalid_file_name".to_string(),
            message: "A file name is required".to_string(),
        });
    }

    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&request.data_base64)
        .map_err(|_| AuthError {
            error: "invalid_file_data".to_string(),
            message: "Invalid file payload".to_string(),
        })?;

    if decoded.is_empty() {
        return Err(AuthError {
            error: "empty_file".to_string(),
            message: "The selected file is empty".to_string(),
        });
    }

    if decoded.len() > MAX_PINNED_FILE_BYTES {
        return Err(AuthError {
            error: "file_too_large".to_string(),
            message: "File exceeds 20MB limit".to_string(),
        });
    }

    let bucket = std::env::var("TIGRIS_BUCKET").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "File storage bucket is not configured".to_string(),
    })?;
    let endpoint = std::env::var("TIGRIS_ENDPOINT")
        .unwrap_or_else(|_| "https://fly.storage.tigris.dev".to_string());
    let access_key = std::env::var("TIGRIS_ACCESS_KEY_ID").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let secret_key = std::env::var("TIGRIS_SECRET_ACCESS_KEY").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let region = std::env::var("TIGRIS_REGION").unwrap_or_else(|_| "auto".to_string());

    let now = chrono::Utc::now();
    let extension = safe_file_extension(&request.file_name, &request.content_type);
    let file_stem = safe_file_stem(&request.file_name);
    let object_key = format!(
        "workspace/{}/files/{}/{:02}/{}-{}.{}",
        vault_id,
        now.format("%Y"),
        now.month(),
        Uuid::now_v7(),
        file_stem,
        extension
    );

    let creds = Credentials::new(access_key, secret_key, None, None, "tigris");
    let shared_config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(aws_config::Region::new(region))
        .credentials_provider(creds)
        .load()
        .await;
    let s3_config = aws_sdk_s3::config::Builder::from(&shared_config)
        .endpoint_url(&endpoint)
        .force_path_style(true)
        .build();
    let s3_client = aws_sdk_s3::Client::from_conf(s3_config);
    let download_name = safe_content_disposition_filename(&request.file_name);

    s3_client
        .put_object()
        .bucket(&bucket)
        .key(&object_key)
        .content_type("application/octet-stream")
        .content_disposition(format!("attachment; filename=\"{}\"", download_name))
        .body(ByteStream::from(decoded))
        .send()
        .await
        .map_err(|error| AuthError {
            error: "upload_failed".to_string(),
            message: format!("Failed to upload file: {}", error),
        })?;

    let signed_url = presign_private_object(&s3_client, &bucket, &object_key).await?;

    Ok(Json(ImageUploadResponse {
        url: signed_url,
        key: object_key,
    }))
}

/// POST /api/sync/vault/:vault_id/images/delete - Delete private workspace objects.
pub async fn delete_user_images(
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<ImageDeleteRequest>,
) -> Result<Json<ImageDeleteResponse>, AuthError> {
    let bucket = std::env::var("TIGRIS_BUCKET").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Image storage bucket is not configured".to_string(),
    })?;

    let endpoint = std::env::var("TIGRIS_ENDPOINT")
        .unwrap_or_else(|_| "https://fly.storage.tigris.dev".to_string());
    let access_key = std::env::var("TIGRIS_ACCESS_KEY_ID").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let secret_key = std::env::var("TIGRIS_SECRET_ACCESS_KEY").map_err(|_| AuthError {
        error: "storage_not_configured".to_string(),
        message: "Object storage credentials are not configured".to_string(),
    })?;
    let region = std::env::var("TIGRIS_REGION").unwrap_or_else(|_| "auto".to_string());

    let creds = Credentials::new(access_key, secret_key, None, None, "tigris");
    let shared_config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(aws_config::Region::new(region))
        .credentials_provider(creds)
        .load()
        .await;
    let s3_config = aws_sdk_s3::config::Builder::from(&shared_config)
        .endpoint_url(&endpoint)
        .force_path_style(true)
        .build();
    let s3_client = aws_sdk_s3::Client::from_conf(s3_config);

    let allowed_prefix = format!("workspace/{}/", vault_id);

    let mut deleted_keys = Vec::new();
    for url in request.urls {
        let Some(object_key) = extract_private_object_key(&url) else {
            continue;
        };

        if !object_key.starts_with(&allowed_prefix) {
            warn!(email = %user.email, %vault_id, key = %object_key, "Rejected object delete outside workspace prefix");
            continue;
        }

        match s3_client
            .delete_object()
            .bucket(&bucket)
            .key(&object_key)
            .send()
            .await
        {
            Ok(_) => deleted_keys.push(object_key),
            Err(err) => {
                warn!(error = %err, "Failed deleting note image object");
            }
        }
    }

    Ok(Json(ImageDeleteResponse { deleted_keys }))
}

pub use ida_shared::types::{CalendarDomainRules, FiscalYearConfig};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudVaultInfo {
    pub vault_id: String,
    pub name: String,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub fiscal_year_config: Option<FiscalYearConfig>,
    #[serde(default)]
    pub account_stages: Option<serde_json::Value>,
    #[serde(default)]
    pub calendar_domain_rules: Option<CalendarDomainRules>,
    #[serde(default)]
    pub slug: Option<String>,
    pub owner_email: String,
    pub org_id: Option<String>,
    /// Opening this URL can grant explicit membership beyond organization discovery.
    #[serde(default)]
    pub can_join_by_domain: bool,
    pub permission: String, // "owner", "write", "read"
    pub chunk_count: i64,
    pub last_modified: i64,
}

/// Deleted vault info returned to client (trash).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeletedVaultInfo {
    #[serde(flatten)]
    pub vault: CloudVaultInfo,
    pub deleted_at: i64,
    pub purge_after: i64,
    #[serde(default)]
    pub deleted_by: Option<String>,
}

/// Response listing vaults
#[derive(Debug, Serialize)]
pub struct VaultsResponse {
    pub vaults: Vec<CloudVaultInfo>,
}

#[derive(Debug, Serialize)]
pub struct DeletedVaultsResponse {
    pub vaults: Vec<DeletedVaultInfo>,
}

#[derive(Debug, Deserialize)]
pub struct SoftDeleteVaultRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

/// Response listing organizations
#[derive(Debug, Serialize)]
pub struct OrganizationsResponse {
    pub organizations: Vec<crate::db::OrganizationInfo>,
}

#[derive(Debug, Serialize)]
pub struct OrgUsersResponse {
    pub users: Vec<crate::db::OrgUserProfile>,
}

#[derive(Debug, Deserialize)]
pub struct UpsertVaultMemberRequest {
    pub email: String,
    pub can_write: bool,
    pub can_admin: bool,
}

#[derive(Debug, Deserialize)]
pub struct RemoveVaultMemberRequest {
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateVaultMemberNameRequest {
    pub email: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateCurrentUserProfileRequest {
    #[serde(default)]
    pub full_name: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub picture: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ShareMutationRequest {
    pub email: String,
}

#[derive(Debug, Serialize)]
pub struct ShareListResponse {
    pub shares: Vec<crate::db::RecordShareEntry>,
}

/// Check if email domain is a consumer/personal domain
pub(crate) fn is_personal_domain(email: &str) -> bool {
    let personal_domains = [
        "gmail.com",
        "googlemail.com",
        "yahoo.com",
        "hotmail.com",
        "outlook.com",
        "live.com",
        "msn.com",
        "icloud.com",
        "me.com",
        "aol.com",
        "protonmail.com",
        "proton.me",
        "mail.com",
        "zoho.com",
    ];

    if let Some(domain) = email.split('@').last() {
        personal_domains.contains(&domain.to_lowercase().as_str())
    } else {
        true // If we can't parse, assume personal
    }
}

fn normalize_share_target_email(raw_email: &str) -> String {
    raw_email.trim().to_ascii_lowercase()
}

const MAX_PROFILE_NAME_CHARS: usize = 120;
const MAX_PROFILE_AVATAR_DATA_URL_BYTES: usize = 8 * 1024 * 1024;

fn normalize_username_input(value: &str) -> String {
    value.trim().trim_start_matches('@').to_ascii_lowercase()
}

fn default_username_slug_from_email(email: &str) -> String {
    let local_part = email.split('@').next().unwrap_or(email);
    let normalized: String = normalize_username_input(local_part)
        .chars()
        .map(|ch| {
            if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
            {
                ch
            } else {
                '-'
            }
        })
        .collect();

    let cleaned = normalized.trim_matches('-');
    let normalized_start =
        cleaned.trim_start_matches(|ch: char| !(ch.is_ascii_lowercase() || ch.is_ascii_digit()));

    if normalized_start.is_empty() {
        "user".to_string()
    } else {
        normalized_start.to_string()
    }
}

fn validate_username_slug(slug: &str) -> Result<(), AuthError> {
    if slug.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Username is required".to_string(),
        });
    }
    if slug.len() > 32 {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Username must be 32 characters or fewer".to_string(),
        });
    }
    if !slug.chars().all(|ch| {
        ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
    }) {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Username can only contain lowercase letters, numbers, periods, underscores, and hyphens"
                .to_string(),
        });
    }
    if !slug
        .chars()
        .next()
        .map(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
        .unwrap_or(false)
    {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Username must start with a letter or number".to_string(),
        });
    }

    Ok(())
}

fn validate_profile_picture(value: &str) -> Result<(), AuthError> {
    if value.starts_with("data:image/") {
        if value.len() > MAX_PROFILE_AVATAR_DATA_URL_BYTES {
            return Err(AuthError {
                error: "invalid_request".to_string(),
                message: "Avatar image is too large (max 8MB)".to_string(),
            });
        }
        if !value.contains(";base64,") {
            return Err(AuthError {
                error: "invalid_request".to_string(),
                message: "Avatar must be a valid image".to_string(),
            });
        }
        return Ok(());
    }

    if value.starts_with("http://") || value.starts_with("https://") {
        return Ok(());
    }

    Err(AuthError {
        error: "invalid_request".to_string(),
        message: "Avatar must be an image URL or uploaded image".to_string(),
    })
}

async fn emit_share_visibility_changed(
    state: &Arc<AuthState>,
    vault_id: &str,
    actor_email: &str,
    target_email: &str,
    entity_type: &str,
    entity_id: &str,
) {
    let actor_email = actor_email.trim().to_ascii_lowercase();
    let target_email = target_email.trim().to_ascii_lowercase();

    let mut recipients = vec![target_email.clone()];
    if actor_email != target_email {
        recipients.push(actor_email.clone());
    }

    let seqs = state
        .db
        .next_realtime_sequences(recipients.len() as i64)
        .await
        .unwrap_or_default();

    let server_ts = chrono::Utc::now().timestamp_millis();

    for (index, recipient) in recipients.iter().enumerate() {
        let server_seq = match seqs.get(index).copied() {
            Some(value) => Some(value),
            None => state.db.next_realtime_sequence().await.ok(),
        };

        let Some(server_seq) = server_seq else {
            continue;
        };

        let msg = SyncMessage::VaultAccessChanged(VaultAccessChangedEvent {
            action: VaultAccessChangeAction::Updated,
            vault_id: vault_id.to_string(),
            vault_name: None,
            actor_email: Some(actor_email.clone()),
            entity_type: Some(entity_type.to_string()),
            entity_id: Some(entity_id.to_string()),
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });

        if let Ok(message_json) = serde_json::to_string(&msg) {
            let _ = state
                .db
                .log_realtime_mutation("user", None, recipient, server_seq, &message_json)
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast(recipient, &message_json)
                .await;
        }
    }
}

/// GET /api/sync/orgs - List organizations user has access to
/// Auto-creates a personal organization for the user if they don't have one
pub async fn list_organizations(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> impl IntoResponse {
    debug!(email = %user.email, "Listing organizations for user");

    // Check if user already has organizations
    let mut organizations = state
        .db
        .get_user_organizations_with_info(&user.email)
        .await
        .unwrap_or_default();

    // Auto-create organization if user doesn't have one
    if organizations.is_empty() {
        let (org_id, org_name) = if is_personal_domain(&user.email) {
            // Personal account - create a "Personal" org tied to their email
            let org_id = format!("personal-{}", user.email.replace(['@', '.'], "-"));
            (org_id, "Personal".to_string())
        } else {
            // Business account - create org based on domain
            let domain = user.email.split('@').last().unwrap_or("unknown");
            let org_name = domain.split('.').next().unwrap_or(domain);
            let org_name = org_name
                .chars()
                .next()
                .map(|c| c.to_uppercase().to_string())
                .unwrap_or_default()
                + &org_name.chars().skip(1).collect::<String>();
            let org_id = format!("org-{}", domain.replace('.', "-"));
            (org_id, org_name)
        };

        // Create the organization
        if let Err(e) = state.db.create_organization(&org_id, &org_name).await {
            warn!(error = %e, "Failed to auto-create organization");
        } else {
            // Add user as admin
            if let Err(e) = state
                .db
                .add_user_permission(&user.email, &org_id, true, true, true)
                .await
            {
                warn!(error = %e, "Failed to add user permission to auto-created org");
            } else {
                info!(email = %user.email, org_id = %org_id, "Auto-created organization for user");
                // Reload organizations
                organizations = state
                    .db
                    .get_user_organizations_with_info(&user.email)
                    .await
                    .unwrap_or_default();
            }
        }
    }

    Json(OrganizationsResponse { organizations })
}

/// GET /api/sync/org/{org_id}/users - List users in an organization
pub async fn list_org_users(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    axum::extract::Path(org_id): axum::extract::Path<String>,
) -> Result<Json<OrgUsersResponse>, AuthError> {
    if !can_read_org(&user, &org_id) {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You do not have access to this organization".to_string(),
        });
    }

    if org_id == "personal" {
        return Ok(Json(OrgUsersResponse {
            users: vec![crate::db::OrgUserProfile {
                email: user.email,
                name: user.name,
                picture: user.picture,
                username: user.username,
                can_read: true,
                can_write: true,
                can_admin: true,
            }],
        }));
    }

    let users = state
        .db
        .list_org_users_with_profile(&org_id)
        .await
        .map_err(|e| {
            warn!(error = %e, org_id = %org_id, "Failed to list org users");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list organization users".to_string(),
            }
        })?;

    Ok(Json(OrgUsersResponse { users }))
}

/// GET /api/sync/vault/:vault_id/members - List users with explicit vault access
pub async fn list_vault_members(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
) -> Result<Json<OrgUsersResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault read access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    let users = state
        .db
        .list_vault_members_with_profile(&vault_id)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to list vault users");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list workspace users".to_string(),
            }
        })?;

    Ok(Json(OrgUsersResponse { users }))
}

/// GET /api/sync/vault/:vault_id/accounts/resolve-by-domain?domain=example.com
/// Resolve an account by normalized domain within a vault.
///
/// This is intentionally vault-scoped (not visibility-scoped) so clients can
/// avoid creating duplicate accounts during calendar auto-linking.
pub async fn resolve_vault_account_by_domain(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<ResolveAccountByDomainQuery>,
) -> Result<Json<ResolveAccountByDomainResponse>, AuthError> {
    let domain = query.domain.trim().to_lowercase();
    if domain.is_empty() {
        return Err(AuthError {
            error: "bad_request".to_string(),
            message: "domain is required".to_string(),
        });
    }

    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        });
    }

    let account = state
        .db
        .find_vault_account_by_normalized_domain(&vault_id, &domain)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, domain = %domain, "Failed to resolve account by domain");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to resolve account".to_string(),
            }
        })?;

    Ok(Json(ResolveAccountByDomainResponse { account }))
}

#[derive(Deserialize)]
struct AccountMergeQuery {
    target_id: String,
    domain: String,
}

async fn get_account_merge_matches(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<AccountMergeQuery>,
) -> Result<Json<Vec<crate::account_merge::MergeMatch>>, AuthError> {
    crate::account_merge::matches(
        state.db.get_pool(),
        &vault_id,
        &user.email,
        &query.target_id,
        &query.domain,
    )
    .await
    .map(Json)
}

async fn confirm_account_merge(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<crate::account_merge::ConfirmMerge>,
) -> Result<Json<ida_sync::AccountMergeResult>, AuthError> {
    // The workspace boundary authorized this write. Run the transaction with
    // maintenance visibility so even other mailboxes' archived mail can move.
    // Only the named rows in this vault are eligible, after record ACL checks.
    let pool = state.db.get_pool().clone();
    tokio::spawn(async move {
        crate::account_merge::confirm(&pool, &vault_id, &user.email, request).await
    })
    .await
    .map_err(|_| AuthError {
        error: "db_error".into(),
        message: "Could not finish the account merge.".into(),
    })?
    .map(Json)
}

/// GET /api/sync/vault/:vault_id/accounts/resolve-by-route?identifier=account-slug
/// Resolve an account route segment within a vault.
pub async fn resolve_vault_account_by_route(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<ResolveAccountByRouteQuery>,
) -> Result<Json<ResolveAccountByRouteResponse>, AuthError> {
    let identifier = query.identifier.trim();
    if identifier.is_empty() {
        return Err(AuthError {
            error: "bad_request".to_string(),
            message: "identifier is required".to_string(),
        });
    }

    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        });
    }

    let account = state
        .db
        .get_vault_account_by_route_identifier(&vault_id, identifier)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, identifier = %identifier, "Failed to resolve account by route identifier");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to resolve account".to_string(),
            }
        })?;

    Ok(Json(ResolveAccountByRouteResponse { account }))
}

/// Return the changes recorded for one account in the authorized workspace.
async fn get_account_updates(
    State(state): State<Arc<AuthState>>,
    Path((vault_id, account_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, AuthError> {
    // Read the account version and its history in the same database snapshot.
    let history = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'updated_at', a.updated_at,
            'updates', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'id', u.id::text, 'updated_at', u.updated_at, 'changes', u.changes
                ) ORDER BY u.updated_at, u.id)
                FROM vault_account_updates u
                WHERE u.vault_id = a.vault_id AND u.account_id = a.id
            ), '[]'::jsonb)
         )
         FROM vault_accounts a
         WHERE a.vault_id = $1 AND a.id = $2 AND NOT a.deleted",
    )
    .bind(&vault_id)
    .bind(&account_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(%error, %vault_id, %account_id, "Failed to read account update history");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to read account update history".to_string(),
        }
    })?;

    Ok(Json(history.unwrap_or_else(
        || serde_json::json!({ "updated_at": null, "updates": [] }),
    )))
}

/// POST /api/sync/vault/:vault_id/members - Add/update member access
pub async fn upsert_vault_member(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<UpsertVaultMemberRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let can_admin = state
        .db
        .can_admin_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault admin access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access in this workspace".to_string(),
        });
    }

    let normalized_target_email = request.email.trim().to_ascii_lowercase();
    let existed_before: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM vault_members WHERE vault_id = $1 AND LOWER(email) = LOWER($2))",
    )
    .bind(&vault_id)
    .bind(&normalized_target_email)
    .fetch_one(state.db.get_pool())
    .await
    .unwrap_or(false);

    state
        .db
        .add_vault_member(&vault_id, &request.email, request.can_write, request.can_admin)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, email = %request.email, "Failed to add vault member");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to add workspace member".to_string(),
            }
        })?;

    // Best-effort realtime signal to the target user so logged-in devices refresh vault access.
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        let server_ts = chrono::Utc::now().timestamp_millis();
        let vault_name = state
            .db
            .get_vault_basic_info(&vault_id)
            .await
            .ok()
            .flatten()
            .map(|(name, _org_id, _logo_url, _updated_at)| name);

        let msg = SyncMessage::VaultAccessChanged(VaultAccessChangedEvent {
            action: if existed_before {
                VaultAccessChangeAction::Updated
            } else {
                VaultAccessChangeAction::Added
            },
            vault_id: vault_id.clone(),
            vault_name,
            actor_email: Some(user.email.clone()),
            entity_type: None,
            entity_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });

        if let Ok(message_json) = serde_json::to_string(&msg) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "user",
                    None,
                    &normalized_target_email,
                    server_seq,
                    &message_json,
                )
                .await;
            // Notify the target user.
            let _ = state
                .db
                .notify_realtime_broadcast(&normalized_target_email, &message_json)
                .await;
            // Also notify all current vault members (e.g. admins watching the members list).
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Added {} to workspace", request.email),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// DELETE /api/sync/vault/:vault_id/members - Remove member access
pub async fn remove_vault_member(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<RemoveVaultMemberRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let can_admin = state
        .db
        .can_admin_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault admin access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access in this workspace".to_string(),
        });
    }

    let owner_email: Option<String> =
        sqlx::query_scalar("SELECT owner_email FROM vaults WHERE vault_id = $1")
            .bind(&vault_id)
            .fetch_optional(state.db.get_pool())
            .await
            .map_err(|e| {
                warn!(error = %e, "Failed to resolve vault owner");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to validate workspace member removal".to_string(),
                }
            })?;

    if owner_email
        .as_ref()
        .map(|owner| owner.eq_ignore_ascii_case(&request.email))
        .unwrap_or(false)
    {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "Cannot remove the workspace owner".to_string(),
        });
    }

    state
        .db
        .remove_vault_member(&vault_id, &request.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, email = %request.email, "Failed to remove vault member");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to remove workspace member".to_string(),
            }
        })?;

    // Best-effort realtime signal to the target user so logged-in devices refresh vault access.
    let normalized_target_email = request.email.trim().to_ascii_lowercase();
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        let server_ts = chrono::Utc::now().timestamp_millis();
        let vault_name = state
            .db
            .get_vault_basic_info(&vault_id)
            .await
            .ok()
            .flatten()
            .map(|(name, _org_id, _logo_url, _updated_at)| name);

        let msg = SyncMessage::VaultAccessChanged(VaultAccessChangedEvent {
            action: VaultAccessChangeAction::Removed,
            vault_id: vault_id.clone(),
            vault_name,
            actor_email: Some(user.email.clone()),
            entity_type: None,
            entity_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });

        if let Ok(message_json) = serde_json::to_string(&msg) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "user",
                    None,
                    &normalized_target_email,
                    server_seq,
                    &message_json,
                )
                .await;
            // Notify the target user.
            let _ = state
                .db
                .notify_realtime_broadcast(&normalized_target_email, &message_json)
                .await;
            // Also notify all current vault members (e.g. admins watching the members list).
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Removed {} from workspace", request.email),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// PUT /api/sync/vault/:vault_id/members/name - Update member display name
pub async fn update_vault_member_name(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<UpdateVaultMemberNameRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let can_admin = state
        .db
        .can_admin_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault admin access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access in this workspace".to_string(),
        });
    }

    state
        .db
        .update_user_name(&request.email, &request.name)
        .await
        .map_err(|e| {
            warn!(error = %e, email = %request.email, "Failed to update workspace user name");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update workspace user name".to_string(),
            }
        })?;

    Ok(Json(MutationResponse {
        success: true,
        message: "Updated workspace user name".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// POST /api/sync/vault/:vault_id/members/invite - Vault-scoped invite (currently direct add)
pub async fn invite_vault_member(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<UpsertVaultMemberRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    upsert_vault_member(State(state), user, Path(vault_id), Json(request)).await
}

/// GET /api/sync/vault/:vault_id/accounts/:account_id/shares - List explicit account shares
pub async fn list_account_shares(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, account_id)): Path<(String, String)>,
) -> Result<Json<ShareListResponse>, AuthError> {
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_account_for_user(&vault_id, &account_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this account".to_string(),
        });
    }

    let shares = state
        .db
        .list_account_shares(&account_id, &vault_id)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, account_id = %account_id, "Failed to list account shares");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list account shares".to_string(),
            }
        })?;

    Ok(Json(ShareListResponse { shares }))
}

/// POST /api/sync/vault/:vault_id/accounts/:account_id/shares - Grant explicit account share
pub async fn grant_account_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, account_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_account_for_user(&vault_id, &account_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this account".to_string(),
        });
    }

    state
        .db
        .grant_account_share(&account_id, &vault_id, &normalized_target_email, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, account_id = %account_id, email = %normalized_target_email, "Failed to grant account share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to grant account share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "account",
        &account_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Account share granted".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// DELETE /api/sync/vault/:vault_id/accounts/:account_id/shares - Revoke explicit account share
pub async fn revoke_account_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, account_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_account_for_user(&vault_id, &account_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this account".to_string(),
        });
    }

    state
        .db
        .revoke_account_share(&account_id, &vault_id, &normalized_target_email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, account_id = %account_id, email = %normalized_target_email, "Failed to revoke account share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to revoke account share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "account",
        &account_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Account share revoked".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// GET /api/sync/vault/:vault_id/sessions/:session_id/shares - List explicit session shares
pub async fn list_session_shares(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, session_id)): Path<(String, String)>,
) -> Result<Json<ShareListResponse>, AuthError> {
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_session_for_user(&vault_id, &session_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this session".to_string(),
        });
    }

    let shares = state
        .db
        .list_session_shares(&session_id, &vault_id)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, session_id = %session_id, "Failed to list session shares");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list session shares".to_string(),
            }
        })?;

    Ok(Json(ShareListResponse { shares }))
}

/// POST /api/sync/vault/:vault_id/sessions/:session_id/shares - Grant explicit session share
pub async fn grant_session_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, session_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_session_for_user(&vault_id, &session_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this session".to_string(),
        });
    }

    state
        .db
        .grant_session_share(&session_id, &vault_id, &normalized_target_email, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, session_id = %session_id, email = %normalized_target_email, "Failed to grant session share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to grant session share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "session",
        &session_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Session share granted".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// DELETE /api/sync/vault/:vault_id/sessions/:session_id/shares - Revoke explicit session share
pub async fn revoke_session_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, session_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_session_for_user(&vault_id, &session_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this session".to_string(),
        });
    }

    state
        .db
        .revoke_session_share(&session_id, &vault_id, &normalized_target_email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, session_id = %session_id, email = %normalized_target_email, "Failed to revoke session share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to revoke session share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "session",
        &session_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Session share revoked".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// GET /api/sync/vault/:vault_id/talk-tracks/:talk_track_id/shares - List explicit talk track shares
pub async fn list_talk_track_shares(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, talk_track_id)): Path<(String, String)>,
) -> Result<Json<ShareListResponse>, AuthError> {
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_talk_track_for_user(&vault_id, &talk_track_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this talk track".to_string(),
        });
    }

    let shares = state
        .db
        .list_talk_track_shares(&talk_track_id, &vault_id)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, talk_track_id = %talk_track_id, "Failed to list talk track shares");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list talk track shares".to_string(),
            }
        })?;

    Ok(Json(ShareListResponse { shares }))
}

/// POST /api/sync/vault/:vault_id/talk-tracks/:talk_track_id/shares - Grant explicit talk track share
pub async fn grant_talk_track_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, talk_track_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_talk_track_for_user(&vault_id, &talk_track_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this talk track".to_string(),
        });
    }

    state
        .db
        .grant_talk_track_share(
            &talk_track_id,
            &vault_id,
            &normalized_target_email,
            &user.email,
        )
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, talk_track_id = %talk_track_id, email = %normalized_target_email, "Failed to grant talk track share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to grant talk track share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "talk_track",
        &talk_track_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Talk track share granted".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// DELETE /api/sync/vault/:vault_id/talk-tracks/:talk_track_id/shares - Revoke explicit talk track share
pub async fn revoke_talk_track_share(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, talk_track_id)): Path<(String, String)>,
    Json(request): Json<ShareMutationRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    let normalized_target_email = normalize_share_target_email(&request.email);

    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false);
    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to manage shares in this vault".to_string(),
        });
    }

    let can_access_record = state
        .db
        .can_access_talk_track_for_user(&vault_id, &talk_track_id, &user.email)
        .await
        .unwrap_or(false);
    if !can_access_record {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this talk track".to_string(),
        });
    }

    state
        .db
        .revoke_talk_track_share(&talk_track_id, &vault_id, &normalized_target_email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, talk_track_id = %talk_track_id, email = %normalized_target_email, "Failed to revoke talk track share");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to revoke talk track share".to_string(),
            }
        })?;

    emit_share_visibility_changed(
        &state,
        &vault_id,
        &user.email,
        &normalized_target_email,
        "talk_track",
        &talk_track_id,
    )
    .await;

    Ok(Json(MutationResponse {
        success: true,
        message: "Talk track share revoked".to_string(),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: None,
        affected_count: 1,
    }))
}

/// GET /api/sync/vaults - List vaults user has access to
///
/// Returns:
/// - All vaults owned by the user (personal vaults)
/// - All vaults shared with organizations the user belongs to
pub async fn list_vaults(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> impl IntoResponse {
    debug!(email = %user.email, "Listing vaults for user");

    let vaults = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .unwrap_or_default();

    Json(VaultsResponse { vaults })
}

/// GET /api/sync/vaults/deleted - List deleted vaults (trash) the user can restore.
pub async fn list_deleted_vaults(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> impl IntoResponse {
    let vaults = state
        .db
        .list_deleted_vaults_for_user(&user.email, &user.org_ids)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(
            |(vault, deleted_at, purge_after, deleted_by)| DeletedVaultInfo {
                vault,
                deleted_at,
                purge_after,
                deleted_by,
            },
        )
        .collect::<Vec<_>>();

    Json(DeletedVaultsResponse { vaults })
}

/// Publish a durable vault tombstone so connected clients immediately stop
/// showing a workspace that has been soft-deleted by any authorized flow.
pub(crate) async fn broadcast_vault_archived(
    state: &Arc<AuthState>,
    vault_id: &str,
    actor_email: &str,
) -> Option<i64> {
    let server_seq = state.db.next_realtime_sequence().await.ok()?;
    let server_ts = chrono::Utc::now().timestamp_millis();
    let mutation = SyncMessage::Vault(VaultMutation {
        action: MutationAction::Delete,
        id: vault_id.to_string(),
        data: None,
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: Some(server_seq),
        server_ts: Some(server_ts),
    });
    let message_json = serde_json::to_string(&mutation).ok()?;
    let _ = state
        .db
        .log_realtime_mutation(
            "vault",
            Some(vault_id),
            actor_email,
            server_seq,
            &message_json,
        )
        .await;
    let _ = state
        .db
        .notify_realtime_broadcast_scope("vault", None, Some(vault_id), &message_json)
        .await;
    Some(server_seq)
}

/// Publish a durable vault update so connected clients can re-list a workspace
/// after its soft-delete marker is removed.
pub(crate) async fn broadcast_vault_restored(
    state: &Arc<AuthState>,
    vault_id: &str,
    actor_email: &str,
) -> Option<i64> {
    let server_seq = state.db.next_realtime_sequence().await.ok()?;
    let server_ts = chrono::Utc::now().timestamp_millis();
    let (name, org_id, logo_url) = state
        .db
        .get_vault_basic_info(vault_id)
        .await
        .ok()
        .flatten()
        .map(|(name, org_id, logo_url, _updated_at)| (name, org_id, logo_url))
        .unwrap_or_else(|| (vault_id.to_string(), None, None));

    let mutation = SyncMessage::Vault(VaultMutation {
        action: MutationAction::Update,
        id: vault_id.to_string(),
        data: Some(VaultData {
            name,
            org_id,
            logo_url,
            account_stages: None,
            calendar_domain_rules: None,
            updated_at: server_ts / 1000,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: Some(server_seq),
        server_ts: Some(server_ts),
    });
    let message_json = serde_json::to_string(&mutation).ok()?;
    let _ = state
        .db
        .log_realtime_mutation(
            "vault",
            Some(vault_id),
            actor_email,
            server_seq,
            &message_json,
        )
        .await;
    let _ = state
        .db
        .notify_realtime_broadcast_scope("vault", None, Some(vault_id), &message_json)
        .await;
    Some(server_seq)
}

/// POST /api/sync/vault/:vault_id/delete - Soft-delete a vault (60-day retention).
pub async fn soft_delete_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<SoftDeleteVaultRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    const RETENTION_DAYS: i64 = 60;

    let can_delete = state
        .db
        .can_delete_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to validate vault delete permissions");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate workspace permissions".to_string(),
            }
        })?;

    if !can_delete {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access to delete this workspace".to_string(),
        });
    }

    state
        .db
        .soft_delete_vault(
            &vault_id,
            &user.email,
            RETENTION_DAYS,
            request.reason.as_deref(),
        )
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to soft-delete vault");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to delete workspace".to_string(),
            }
        })?;

    let response_server_seq = broadcast_vault_archived(&state, &vault_id, &user.email).await;

    Ok(Json(MutationResponse {
        success: true,
        message: format!(
            "Workspace {} moved to trash for {} days",
            vault_id, RETENTION_DAYS
        ),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: response_server_seq,
        affected_count: 1,
    }))
}

/// POST /api/sync/vault/:vault_id/restore - Restore a soft-deleted vault.
pub async fn restore_deleted_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
) -> Result<Json<MutationResponse>, AuthError> {
    let can_delete = state
        .db
        .can_delete_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to validate vault restore permissions");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate workspace permissions".to_string(),
            }
        })?;

    if !can_delete {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You need admin access to restore this workspace".to_string(),
        });
    }

    state
        .db
        .restore_vault(&vault_id, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to restore vault");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to restore workspace".to_string(),
            }
        })?;

    let response_server_seq = broadcast_vault_restored(&state, &vault_id, &user.email).await;

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Workspace {} restored", vault_id),
        server_version: chrono::Utc::now().timestamp(),
        server_seq: response_server_seq,
        affected_count: 1,
    }))
}

/// GET /api/sync/vault/:vault_id - Pull chunks from a vault
pub async fn pull_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<PullQuery>,
) -> Result<Json<SyncResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        since = query.since,
        "Pull vault request"
    );

    // Check if user can access this vault
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_read {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            "User attempted to read from unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    // Apply pagination limits (default 200, max 500)
    let limit = query.limit.unwrap_or(200).min(500);
    let offset = query.offset.unwrap_or(0);

    // Get chunks since timestamp with pagination
    let (chunks, deleted_ids, server_version, total_chunks, has_more) = state
        .db
        .get_vault_chunks_since(&vault_id, query.since, limit, offset)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to get vault chunks");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve chunks".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        offset = offset,
        limit = limit,
        chunks_count = chunks.len(),
        deleted_count = deleted_ids.len(),
        total_chunks = total_chunks,
        has_more = has_more,
        "Returning vault sync data"
    );

    Ok(Json(SyncResponse {
        chunks,
        deleted_ids,
        server_version,
        total_chunks: Some(total_chunks),
        has_more,
    }))
}

/// POST /api/sync/vault/:vault_id - Push chunks to a vault
pub async fn push_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<PushChunksRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        chunks_count = request.chunks.len(),
        "Push vault request"
    );

    // Check if user can write to this vault
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_write {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            "User attempted to write to unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    let chunks_count = request.chunks.len();
    let chunk_ids: Vec<String> = request.chunks.iter().map(|c| c.id.clone()).collect();

    // Upsert chunks
    let server_version = state
        .db
        .upsert_vault_chunks(&vault_id, request.chunks, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to upsert vault chunks");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to save chunks".to_string(),
            }
        })?;

    // Log minimal chunk mutations for server_seq-based catch-up.
    // Chunk bodies are fetched on-demand via HTTP to avoid bloating the mutation log.
    let mut server_seq_last: Option<i64> = None;
    if !chunk_ids.is_empty() {
        if let Ok(seqs) = state
            .db
            .next_realtime_sequences(chunk_ids.len() as i64)
            .await
        {
            let server_ts = chrono::Utc::now().timestamp_millis();
            for (chunk_id, server_seq) in chunk_ids.into_iter().zip(seqs.into_iter()) {
                server_seq_last = Some(server_seq);
                let msg = SyncMessage::Chunk(ChunkMutation {
                    action: MutationAction::Update,
                    vault_id: vault_id.clone(),
                    chunk_id,
                    data: None,
                    mutation_id: None,
                    device_id: None,
                    client_ts: None,
                    origin_connection_id: None,
                    server_seq: Some(server_seq),
                    server_ts: Some(server_ts),
                });
                if let Ok(message_json) = serde_json::to_string(&msg) {
                    let _ = state
                        .db
                        .log_realtime_mutation(
                            "vault",
                            Some(&vault_id),
                            &user.email,
                            server_seq,
                            &message_json,
                        )
                        .await;
                    let _ = state
                        .db
                        .notify_realtime_broadcast_scope(
                            "vault",
                            None,
                            Some(&vault_id),
                            &message_json,
                        )
                        .await;
                }
            }
        }
    }

    info!(
        email = %user.email,
        vault_id = %vault_id,
        chunks_count = chunks_count,
        "Vault chunks pushed successfully"
    );

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Successfully saved {} chunks", chunks_count),
        server_version,
        server_seq: server_seq_last,
        affected_count: chunks_count,
    }))
}

/// POST /api/sync/vault/:vault_id/chunks/fetch - Fetch specific chunks by ID
pub async fn fetch_vault_chunks(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<FetchChunksRequest>,
) -> Result<Json<FetchChunksResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .unwrap_or(false);
    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    let mut chunk_ids = request.chunk_ids;
    if chunk_ids.len() > 500 {
        chunk_ids.truncate(500);
    }

    let chunks = state
        .db
        .get_vault_chunks_by_ids(&vault_id, &chunk_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to fetch vault chunks by IDs");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve chunks".to_string(),
            }
        })?;

    Ok(Json(FetchChunksResponse { chunks }))
}

/// GET /api/sync/vault/:vault_id/sources - List source summaries for a vault
pub async fn list_vault_sources(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
) -> Result<Json<VaultSourcesResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .unwrap_or(false);
    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    let sources = state.db.list_vault_sources(&vault_id).await.map_err(|e| {
        warn!(error = %e, vault_id = %vault_id, "Failed to list vault sources");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to retrieve sources".to_string(),
        }
    })?;

    let payload = sources
        .into_iter()
        .map(|source| VaultSourceSummary {
            source_id: source.source_id,
            source_name: source.source_name,
            source_type: source.source_type,
            chunk_count: source.chunk_count,
            created_at: source.created_at,
            updated_at: source.updated_at,
            created_by: source.created_by,
        })
        .collect();

    Ok(Json(VaultSourcesResponse { sources: payload }))
}

/// GET /api/sync/vault/:vault_id/source/:source_id/chunks - Pull chunks for one source
pub async fn pull_vault_source_chunks(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, source_id)): Path<(String, String)>,
    Query(query): Query<VaultSourceChunksQuery>,
) -> Result<Json<VaultSourceChunksResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .unwrap_or(false);
    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    let limit = query.limit.unwrap_or(500).clamp(1, 1000);
    let offset = query.offset.unwrap_or(0).max(0);

    let (chunks, total_chunks, has_more) = state
        .db
        .get_vault_source_chunks(&vault_id, &source_id, limit, offset)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, source_id = %source_id, "Failed to pull source chunks");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve source chunks".to_string(),
            }
        })?;

    Ok(Json(VaultSourceChunksResponse {
        chunks,
        total_chunks,
        has_more,
    }))
}

/// POST /api/sync/vault/:vault_id/search - Semantic search over vault chunks by embedding
pub async fn search_vault_chunks(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<SearchVaultChunksRequest>,
) -> Result<Json<SearchVaultChunksResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .unwrap_or(false);
    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to read from this vault".to_string(),
        });
    }

    let limit = request.limit.clamp(1, 20);

    let scored_chunks = state
        .db
        .search_vault_chunks_by_embedding(&vault_id, &request.embedding, limit)
        .await
        .map_err(|e| {
            warn!(error = %e, vault_id = %vault_id, "Failed to search vault chunks");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to search vault chunks".to_string(),
            }
        })?;

    let results = scored_chunks
        .into_iter()
        .map(|(chunk, score)| VaultSearchResult {
            id: chunk.id,
            source_id: chunk.source_id,
            file_path: chunk.file_path,
            title: chunk.title,
            heading: chunk.heading,
            content: chunk.content,
            chunk_index: chunk.chunk_index,
            url: chunk.url,
            source_type: chunk.source_type,
            source_name: chunk.source_name,
            source_url: chunk.source_url,
            score,
        })
        .collect();

    Ok(Json(SearchVaultChunksResponse { results }))
}

/// POST /api/sync/vault/:vault_id/check - Check which chunks need to be uploaded (delta sync)
pub async fn check_vault_chunks(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<CheckChunksRequest>,
) -> Result<Json<CheckChunksResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        chunks_count = request.chunks.len(),
        "Check vault chunks request"
    );

    // Check if user can write to this vault (they're about to upload)
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_write {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            "User attempted to check chunks in unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    let response = state
        .db
        .check_chunks_need_upload(&vault_id, &request.chunks)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check chunks");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check chunks".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        needs_upload = response.needs_upload.len(),
        already_synced = response.already_synced,
        "Chunk check completed"
    );

    Ok(Json(response))
}

/// Request to update source metadata
#[derive(Debug, Deserialize)]
pub struct UpdateSourceMetadataRequest {
    pub name: String,
}

/// PUT /api/sync/vault/:vault_id/source/:source_id - Update source metadata (name)
pub async fn update_source_metadata(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, source_id)): Path<(String, String)>,
    Json(request): Json<UpdateSourceMetadataRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        source_id = %source_id,
        name = %request.name,
        "Update source metadata request"
    );

    // Check if user can write to this vault
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_write {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            "User attempted to update source in unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    // Update source metadata
    let (server_version, affected_count) = state
        .db
        .update_source_metadata(&vault_id, &source_id, &request.name)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to update source metadata");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update source metadata".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        source_id = %source_id,
        chunks_updated = affected_count,
        "Source metadata updated successfully"
    );

    let mut response_server_seq: Option<i64> = None;
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        response_server_seq = Some(server_seq);
        let server_ts = chrono::Utc::now().timestamp_millis();
        let mutation = SyncMessage::Source(SourceMutation {
            action: MutationAction::Update,
            vault_id: vault_id.clone(),
            source_id: source_id.clone(),
            data: Some(SourceData {
                name: request.name.clone(),
                updated_at: server_ts / 1000,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });
        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(&vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!(
            "Successfully updated source name for {} chunks",
            affected_count
        ),
        server_version,
        server_seq: response_server_seq,
        affected_count,
    }))
}

/// DELETE /api/sync/vault/:vault_id/source/:source_id - Delete a source from vault
pub async fn delete_vault_source(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, source_id)): Path<(String, String)>,
) -> Result<Json<MutationResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        source_id = %source_id,
        "Delete vault source request"
    );

    // Check if user can write to this vault
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_write {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            "User attempted to delete from unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    // Delete all chunks for this source in this vault
    let (server_version, deleted_count) = state
        .db
        .delete_vault_source(&vault_id, &source_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to delete vault source");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to delete source".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        source_id = %source_id,
        chunks_deleted = deleted_count,
        "Vault source deleted successfully"
    );

    let mut response_server_seq: Option<i64> = None;
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        response_server_seq = Some(server_seq);
        let server_ts = chrono::Utc::now().timestamp_millis();
        let mutation = SyncMessage::Source(SourceMutation {
            action: MutationAction::Delete,
            vault_id: vault_id.clone(),
            source_id: source_id.clone(),
            data: None,
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });
        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(&vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Successfully deleted {} chunks for source", deleted_count),
        server_version,
        server_seq: response_server_seq,
        affected_count: deleted_count,
    }))
}

/// Request to register/update a vault in the cloud
#[derive(Debug, Deserialize)]
pub struct RegisterVaultRequest {
    pub name: String,
    /// Optional slug to preserve or explicitly set URL identity independent from name changes
    pub slug: Option<String>,
    /// Optional org_id to share this vault with an organization
    pub org_id: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub fiscal_year_config: Option<FiscalYearConfig>,
    #[serde(default)]
    pub account_stages: Option<serde_json::Value>,
    #[serde(default)]
    pub calendar_domain_rules: Option<serde_json::Value>,
}

/// POST /api/sync/vault/:vault_id/register - Register a vault in the cloud
pub async fn register_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<RegisterVaultRequest>,
) -> Result<Json<CloudVaultInfo>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        name = %request.name,
        slug = ?request.slug,
        org_id = ?request.org_id,
        "Register vault request"
    );

    // Vault permissions are vault-scoped; org_id is metadata only.
    let vault_exists = state.db.vault_exists(&vault_id).await.map_err(|e| {
        warn!(error = %e, "Failed to check vault existence");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to validate vault permissions".to_string(),
        }
    })?;

    let can_write_existing = if vault_exists {
        state
            .db
            .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
            .await
            .map_err(|e| {
                warn!(error = %e, "Failed to validate vault permissions");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to validate vault permissions".to_string(),
                }
            })?
    } else {
        true
    };

    if !can_write_existing {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    let vault = state
        .db
        .register_vault(
            &vault_id,
            &request.name,
            request.slug.as_deref(),
            request.logo_url.as_deref(),
            &user.email,
            request.org_id.as_deref(),
            request.fiscal_year_config.as_ref(),
            request.account_stages.as_ref(),
            request.calendar_domain_rules.as_ref(),
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to register vault");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to register vault".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        "Vault registered successfully"
    );

    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        let server_ts = chrono::Utc::now().timestamp_millis();
        let mutation = SyncMessage::Vault(VaultMutation {
            action: MutationAction::Update,
            id: vault_id.clone(),
            data: Some(VaultData {
                name: request.name.clone(),
                org_id: request.org_id.clone(),
                logo_url: vault.logo_url.clone(),
                account_stages: vault.account_stages.clone(),
                calendar_domain_rules: request.calendar_domain_rules.clone(),
                updated_at: server_ts / 1000,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });
        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(&vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(vault))
}

/// GET /api/sync/me - Get current user info
pub async fn get_current_user(user: AuthenticatedUser) -> Json<AuthenticatedUser> {
    Json(user)
}

/// PUT /api/sync/profile - Update current user's profile.
pub async fn update_current_user_profile(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<UpdateCurrentUserProfileRequest>,
) -> Result<Json<AuthenticatedUser>, AuthError> {
    let existing_user = state.db.get_user_by_email(&user.email).await.map_err(|e| {
        warn!(error = %e, email = %user.email, "Failed to load current user profile before update");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to load current profile".to_string(),
        }
    })?;

    let current_name = existing_user
        .as_ref()
        .map(|value| value.name.clone())
        .unwrap_or_else(|| user.name.clone());
    let next_name = request
        .full_name
        .as_deref()
        .map(str::trim)
        .unwrap_or(current_name.as_str())
        .to_string();

    if next_name.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Full name is required".to_string(),
        });
    }
    if next_name.chars().count() > MAX_PROFILE_NAME_CHARS {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: format!(
                "Full name must be {} characters or fewer",
                MAX_PROFILE_NAME_CHARS
            ),
        });
    }

    let current_username = existing_user
        .as_ref()
        .and_then(|value| value.username.clone())
        .or(user.username.clone());
    let next_username = match request.username {
        Some(raw_username) => {
            let trimmed = raw_username.trim();
            if trimmed.is_empty() {
                return Err(AuthError {
                    error: "invalid_request".to_string(),
                    message: "Username is required".to_string(),
                });
            } else {
                let normalized = normalize_username_input(trimmed);
                validate_username_slug(&normalized)?;
                Some(normalized)
            }
        }
        None => Some(
            current_username
                .as_deref()
                .map(normalize_username_input)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| default_username_slug_from_email(&user.email)),
        ),
    };

    let current_picture = existing_user
        .as_ref()
        .and_then(|value| value.picture.clone())
        .or(user.picture.clone());
    let next_picture = match request.picture {
        Some(raw_picture) => {
            let trimmed = raw_picture.trim();
            if trimmed.is_empty() {
                None
            } else {
                validate_profile_picture(trimmed)?;
                Some(trimmed.to_string())
            }
        }
        None => current_picture,
    };

    let current_role = existing_user.as_ref().and_then(|value| value.role.clone());
    let next_role = match request.role {
        Some(raw_role) => {
            let trimmed = raw_role.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => current_role,
    };

    let updated_user = state
        .db
        .update_user_profile(
            &user.email,
            &next_name,
            next_username.as_deref(),
            next_role.as_deref(),
            next_picture.as_deref(),
        )
        .await
        .map_err(|e| {
            let message = e.to_string();
            warn!(error = %message, email = %user.email, "Failed updating current user profile");

            if message.to_ascii_lowercase().contains("username")
                && message.to_ascii_lowercase().contains("taken")
            {
                AuthError {
                    error: "conflict".to_string(),
                    message,
                }
            } else {
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to update profile".to_string(),
                }
            }
        })?;

    Ok(Json(AuthenticatedUser {
        email: updated_user.email,
        name: updated_user.name,
        username: updated_user.username,
        role: updated_user.role,
        picture: updated_user.picture,
        org_ids: user.org_ids,
        writable_orgs: user.writable_orgs,
    }))
}

async fn is_catchup_message_visible_to_user(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    message: &SyncMessage,
) -> bool {
    match message {
        SyncMessage::TalkTrack(m) => {
            let mut vault_id = m
                .data
                .as_ref()
                .and_then(|data| data.vault_id.as_deref())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string());

            if vault_id.is_none() {
                vault_id = state
                    .db
                    .get_talk_track_vault_and_owner(&m.id)
                    .await
                    .ok()
                    .flatten()
                    .map(|(value, _owner_email)| value);
            }

            let Some(vault_id) = vault_id else {
                return false;
            };

            match m.action {
                MutationAction::Delete => state
                    .db
                    .can_access_talk_track_event_for_user(&vault_id, &m.id, &user.email)
                    .await
                    .unwrap_or(false),
                MutationAction::Create | MutationAction::Update => state
                    .db
                    .can_access_talk_track_for_user(&vault_id, &m.id, &user.email)
                    .await
                    .unwrap_or(false),
            }
        }
        _ => true,
    }
}

// ============================================================================
// HTTP Catch-up (server_seq)
// ============================================================================

/// GET /api/sync/catchup/head - Get current head server_seq (best-effort)
pub async fn catchup_head(State(state): State<Arc<AuthState>>) -> Json<CatchUpHeadResponse> {
    let head_seq = state.db.get_realtime_head_seq().await.unwrap_or(0);
    Json(CatchUpHeadResponse { head_seq })
}

/// GET /api/sync/catchup/all - Pull all mutations visible to the user since server_seq
pub async fn catchup_all(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<CatchUpQuery>,
) -> Result<Json<CatchUpBatchResponse>, AuthError> {
    let limit = query.limit.unwrap_or(500).min(1000);

    // Vault IDs the user can read
    let vaults = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .unwrap_or_default();
    let vault_ids: Vec<String> = vaults.into_iter().map(|v| v.vault_id).collect();

    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT server_seq, message FROM realtime_mutations_log\n         WHERE server_seq > $1 AND (\n           (scope_type = 'user' AND email = $2)\n           OR (scope_type = 'org' AND scope_id = ANY($3))\n           OR (scope_type = 'vault' AND scope_id = ANY($4))\n         )\n         ORDER BY server_seq ASC\n         LIMIT $5",
    )
    .bind(query.since_seq)
    .bind(&user.email)
    .bind(&user.org_ids)
    .bind(&vault_ids)
    .bind(limit)
    .fetch_all(state.db.get_pool())
    .await
    .map_err(|e| {
        warn!(error = %e, "Failed to list catch-up (all) mutations");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to retrieve catch-up data".to_string(),
        }
    })?;

    let last_seq = rows.last().map(|(s, _)| *s).unwrap_or(query.since_seq);
    let fetched_count = rows.len() as i64;
    let mut messages = Vec::with_capacity(rows.len());
    for (_seq, payload) in rows {
        if let Ok(message) = serde_json::from_str::<SyncMessage>(&payload) {
            if !is_catchup_message_visible_to_user(&state, &user, &message).await {
                continue;
            }
        }
        messages.push(payload);
    }
    let has_more = fetched_count >= limit;
    Ok(Json(CatchUpBatchResponse {
        messages,
        last_seq,
        has_more,
    }))
}

/// GET /api/sync/catchup/user - Pull user-scoped mutations since server_seq
pub async fn catchup_user(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<CatchUpQuery>,
) -> Result<Json<CatchUpBatchResponse>, AuthError> {
    let limit = query.limit.unwrap_or(500).min(1000);
    let rows = state
        .db
        .list_realtime_mutations_since_limit(&user.email, query.since_seq, limit)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list user catch-up mutations");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve catch-up data".to_string(),
            }
        })?;

    let last_seq = rows.last().map(|(s, _)| *s).unwrap_or(query.since_seq);
    let fetched_count = rows.len() as i64;
    let mut messages = Vec::with_capacity(rows.len());
    for (_seq, payload) in rows {
        if let Ok(message) = serde_json::from_str::<SyncMessage>(&payload) {
            if !is_catchup_message_visible_to_user(&state, &user, &message).await {
                continue;
            }
        }
        messages.push(payload);
    }
    let has_more = fetched_count >= limit;
    Ok(Json(CatchUpBatchResponse {
        messages,
        last_seq,
        has_more,
    }))
}

/// GET /api/sync/catchup/org/:org_id - Pull org-scoped mutations since server_seq
pub async fn catchup_org(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(org_id): Path<String>,
    Query(query): Query<CatchUpQuery>,
) -> Result<Json<CatchUpBatchResponse>, AuthError> {
    if !user.org_ids.contains(&org_id) {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this organization".to_string(),
        });
    }

    let limit = query.limit.unwrap_or(500).min(1000);
    let rows = state
        .db
        .list_realtime_org_mutations_since_limit(&org_id, query.since_seq, limit)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list org catch-up mutations");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve catch-up data".to_string(),
            }
        })?;

    let last_seq = rows.last().map(|(s, _)| *s).unwrap_or(query.since_seq);
    let messages = rows.into_iter().map(|(_, m)| m).collect::<Vec<_>>();
    let has_more = (messages.len() as i64) >= limit;
    Ok(Json(CatchUpBatchResponse {
        messages,
        last_seq,
        has_more,
    }))
}

/// GET /api/sync/catchup/vault/:vault_id - Pull vault-scoped mutations since server_seq
pub async fn catchup_vault(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<CatchUpQuery>,
) -> Result<Json<CatchUpBatchResponse>, AuthError> {
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .unwrap_or(false);
    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        });
    }

    let limit = query.limit.unwrap_or(500).min(1000);
    let rows = state
        .db
        .list_realtime_vault_mutations_since_limit(&vault_id, query.since_seq, limit)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list vault catch-up mutations");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve catch-up data".to_string(),
            }
        })?;

    let last_seq = rows.last().map(|(s, _)| *s).unwrap_or(query.since_seq);
    let fetched_count = rows.len() as i64;
    let mut messages = Vec::with_capacity(rows.len());
    for (_seq, payload) in rows {
        if let Ok(message) = serde_json::from_str::<SyncMessage>(&payload) {
            if !is_catchup_message_visible_to_user(&state, &user, &message).await {
                continue;
            }
        }
        messages.push(payload);
    }
    let has_more = fetched_count >= limit;
    Ok(Json(CatchUpBatchResponse {
        messages,
        last_seq,
        has_more,
    }))
}

// ============================================================================
// User Data Sync Endpoints
// ============================================================================

/// Query parameters for user data pull endpoint
#[derive(Debug, Deserialize)]
pub struct UserDataPullQuery {
    /// Timestamp of last sync (0 for full sync)
    #[serde(default)]
    pub since: i64,
    /// Bounded active-workspace preview. Never represents a completed sync.
    #[serde(default)]
    pub bootstrap_vault_id: Option<String>,
}

#[derive(Serialize)]
struct UserDataBootstrapResponse {
    #[serde(flatten)]
    data: UserDataSync,
    bootstrap_preview: bool,
}

/// Response for user data push
#[derive(Debug, Serialize)]
pub struct UserDataPushResponse {
    pub success: bool,
    pub server_version: i64,
    pub accounts_synced: usize,
    /// Exact account ids that passed vault authorization and were committed.
    /// The aggregate count alone is not a per-row acknowledgement because a
    /// mixed push can contain rows that are stripped before persistence.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub account_ids_synced: Vec<String>,
    pub notes_synced: usize,
    #[serde(default)]
    pub sessions_synced: usize,
    #[serde(default)]
    pub session_notes_synced: usize,
    #[serde(default)]
    pub transcriptions_synced: usize,
    #[serde(default)]
    pub pinned_resources_synced: usize,
}

/// GET /api/sync/user-data - Pull user data (accounts, notes) from cloud
pub async fn pull_user_data(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<UserDataPullQuery>,
) -> Result<Response, AuthError> {
    debug!(
        email = %user.email,
        since = query.since,
        "Pull user data request"
    );

    let readable_vault_ids = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to resolve readable workspaces for user data");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate workspace permissions".to_string(),
            }
        })?
        .into_iter()
        .map(|vault| vault.vault_id)
        .collect::<Vec<_>>();

    if let Some(vault_id) = query.bootstrap_vault_id.as_ref() {
        if !readable_vault_ids.contains(vault_id) {
            return Err(AuthError {
                error: "forbidden".to_string(),
                message: "You don't have access to this workspace".to_string(),
            });
        }
    }

    let data = state
        .db
        .with_workspace_context(&user.email, &readable_vault_ids, async {
            if let Some(vault_id) = query.bootstrap_vault_id.as_ref() {
                state
                    .db
                    .get_user_data_bootstrap(&user.email, vault_id)
                    .await
            } else {
                state.db.get_user_data_since(&user.email, query.since).await
            }
        })
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to get user data");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve user data".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        accounts = data.accounts.len(),
        notes = data.account_notes.len(),
        tasks = data.account_tasks.len(),
        sessions = data.sessions.len(),
        session_notes = data.session_notes.len(),
        transcriptions = data.transcriptions.len(),
        pinned_resources = data.pinned_resources.len(),
        deleted_accounts = data.deleted_account_ids.len(),
        deleted_notes = data.deleted_note_ids.len(),
        deleted_tasks = data.deleted_task_ids.len(),
        "Returning user data"
    );

    if query.bootstrap_vault_id.is_some() {
        return Ok(Json(UserDataBootstrapResponse {
            data,
            bootstrap_preview: true,
        })
        .into_response());
    }
    Ok(Json(data).into_response())
}

/// POST /api/sync/user-data - Push user data to cloud
pub async fn push_user_data(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(mut request): Json<PushUserDataRequest>,
) -> Result<Json<UserDataPushResponse>, AuthError> {
    fn normalize_unix_seconds(value: i64) -> i64 {
        if value > 100_000_000_000 {
            value / 1000
        } else {
            value
        }
    }

    fn normalize_optional_unix_seconds(value: Option<i64>) -> Option<i64> {
        value.map(normalize_unix_seconds)
    }

    fn normalized_non_empty_id(id: &str) -> Option<String> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    fn normalize_deleted_ids(ids: Vec<String>) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for id in ids {
            if let Some(normalized) = normalized_non_empty_id(&id) {
                if seen.insert(normalized.clone()) {
                    out.push(normalized);
                }
            }
        }
        out
    }

    for account in &mut request.accounts {
        account.created_at = normalize_unix_seconds(account.created_at);
        account.updated_at = normalize_unix_seconds(account.updated_at);
    }
    for note in &mut request.account_notes {
        note.created_at = normalize_unix_seconds(note.created_at);
        note.updated_at = normalize_unix_seconds(note.updated_at);
    }
    for comment in &mut request.account_comments {
        comment.created_at = normalize_unix_seconds(comment.created_at);
        comment.updated_at = normalize_unix_seconds(comment.updated_at);
    }
    for task in &mut request.account_tasks {
        task.created_at = normalize_unix_seconds(task.created_at);
        task.updated_at = normalize_unix_seconds(task.updated_at);
    }
    for session in &mut request.sessions {
        session.created_at = normalize_unix_seconds(session.created_at);
        session.updated_at = normalize_unix_seconds(session.updated_at);
        session.ended_at = normalize_optional_unix_seconds(session.ended_at);
    }
    for note in &mut request.session_notes {
        note.created_at = normalize_unix_seconds(note.created_at);
        note.updated_at = normalize_unix_seconds(note.updated_at);
    }
    for transcription in &mut request.transcriptions {
        transcription.timestamp = normalize_unix_seconds(transcription.timestamp);
    }
    for resource in &mut request.pinned_resources {
        resource.timestamp = normalize_unix_seconds(resource.timestamp);
    }
    for person in &mut request.people {
        person.created_at = normalize_unix_seconds(person.created_at);
        person.updated_at = normalize_unix_seconds(person.updated_at);
    }
    for link in &mut request.account_people {
        link.created_at = normalize_unix_seconds(link.created_at);
        link.updated_at = normalize_unix_seconds(link.updated_at);
    }
    for link in &mut request.session_people {
        link.created_at = normalize_unix_seconds(link.created_at);
        link.updated_at = normalize_unix_seconds(link.updated_at);
    }

    let mut dedup_accounts: std::collections::HashMap<String, crate::db::CloudAccount> =
        std::collections::HashMap::new();
    for mut account in std::mem::take(&mut request.accounts) {
        let Some(id) = normalized_non_empty_id(&account.id) else {
            continue;
        };
        account.id = id.clone();

        let replace = dedup_accounts
            .get(&id)
            .map(|existing| account.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_accounts.insert(id, account);
        }
    }
    request.accounts = dedup_accounts.into_values().collect();

    let mut dedup_account_notes: std::collections::HashMap<String, crate::db::CloudAccountNote> =
        std::collections::HashMap::new();
    for mut note in std::mem::take(&mut request.account_notes) {
        let Some(id) = normalized_non_empty_id(&note.id) else {
            continue;
        };
        note.id = id.clone();

        let replace = dedup_account_notes
            .get(&id)
            .map(|existing| note.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_account_notes.insert(id, note);
        }
    }
    request.account_notes = dedup_account_notes.into_values().collect();

    let mut dedup_account_comments: std::collections::HashMap<
        String,
        crate::db::CloudAccountComment,
    > = std::collections::HashMap::new();
    for mut comment in std::mem::take(&mut request.account_comments) {
        let Some(id) = normalized_non_empty_id(&comment.id) else {
            continue;
        };
        comment.id = id.clone();

        let replace = dedup_account_comments
            .get(&id)
            .map(|existing| comment.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_account_comments.insert(id, comment);
        }
    }
    request.account_comments = dedup_account_comments.into_values().collect();

    let mut dedup_account_tasks: std::collections::HashMap<String, crate::db::CloudAccountTask> =
        std::collections::HashMap::new();
    for mut task in std::mem::take(&mut request.account_tasks) {
        let Some(id) = normalized_non_empty_id(&task.id) else {
            continue;
        };
        task.id = id.clone();

        let replace = dedup_account_tasks
            .get(&id)
            .map(|existing| task.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_account_tasks.insert(id, task);
        }
    }
    request.account_tasks = dedup_account_tasks.into_values().collect();

    let mut dedup_sessions: std::collections::HashMap<String, crate::db::CloudSession> =
        std::collections::HashMap::new();
    for mut session in std::mem::take(&mut request.sessions) {
        let Some(id) = normalized_non_empty_id(&session.id) else {
            continue;
        };
        session.id = id.clone();

        let replace = dedup_sessions
            .get(&id)
            .map(|existing| session.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_sessions.insert(id, session);
        }
    }
    request.sessions = dedup_sessions.into_values().collect();

    let mut dedup_session_notes: std::collections::HashMap<String, crate::db::CloudSessionNote> =
        std::collections::HashMap::new();
    for mut note in std::mem::take(&mut request.session_notes) {
        let Some(id) = normalized_non_empty_id(&note.id) else {
            continue;
        };
        note.id = id.clone();

        let replace = dedup_session_notes
            .get(&id)
            .map(|existing| note.updated_at >= existing.updated_at)
            .unwrap_or(true);
        if replace {
            dedup_session_notes.insert(id, note);
        }
    }
    request.session_notes = dedup_session_notes.into_values().collect();

    let mut dedup_transcriptions: std::collections::HashMap<String, crate::db::CloudTranscription> =
        std::collections::HashMap::new();
    for mut transcription in std::mem::take(&mut request.transcriptions) {
        let Some(id) = normalized_non_empty_id(&transcription.id) else {
            continue;
        };
        transcription.id = id.clone();

        let replace = dedup_transcriptions
            .get(&id)
            .map(|existing| transcription.timestamp >= existing.timestamp)
            .unwrap_or(true);
        if replace {
            dedup_transcriptions.insert(id, transcription);
        }
    }
    request.transcriptions = dedup_transcriptions.into_values().collect();

    let mut dedup_pinned: std::collections::HashMap<String, crate::db::CloudPinnedResource> =
        std::collections::HashMap::new();
    for mut resource in std::mem::take(&mut request.pinned_resources) {
        let Some(id) = normalized_non_empty_id(&resource.id) else {
            continue;
        };
        resource.id = id.clone();

        let replace = dedup_pinned
            .get(&id)
            .map(|existing| resource.timestamp >= existing.timestamp)
            .unwrap_or(true);
        if replace {
            dedup_pinned.insert(id, resource);
        }
    }
    request.pinned_resources = dedup_pinned.into_values().collect();

    request.deleted_account_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_account_ids));
    request.deleted_note_ids = normalize_deleted_ids(std::mem::take(&mut request.deleted_note_ids));
    request.deleted_comment_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_comment_ids));
    request.deleted_task_ids = normalize_deleted_ids(std::mem::take(&mut request.deleted_task_ids));
    request.deleted_session_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_session_ids));
    request.deleted_session_note_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_session_note_ids));
    request.deleted_transcription_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_transcription_ids));
    request.deleted_pinned_resource_ids =
        normalize_deleted_ids(std::mem::take(&mut request.deleted_pinned_resource_ids));

    debug!(
        email = %user.email,
        accounts = request.accounts.len(),
        notes = request.account_notes.len(),
        tasks = request.account_tasks.len(),
        sessions = request.sessions.len(),
        session_notes = request.session_notes.len(),
        transcriptions = request.transcriptions.len(),
        pinned_resources = request.pinned_resources.len(),
        "Push user data request"
    );

    let notes_count = request.account_notes.len();
    let sessions_count = request.sessions.len();
    let session_notes_count = request.session_notes.len();
    let transcriptions_count = request.transcriptions.len();
    let pinned_resources_count = request.pinned_resources.len();

    // Sanitize vault assignments to writable vaults only.
    let writable_vault_ids = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list writable vaults for user-data push");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?
        .into_iter()
        .filter(|v| v.permission == "owner" || v.permission == "admin" || v.permission == "write")
        .map(|v| v.vault_id)
        .collect::<std::collections::HashSet<_>>();

    let mut stripped_account_vaults = 0usize;
    let mut stripped_session_vaults = 0usize;

    for account in &mut request.accounts {
        if let Some(vault_id) = account.vault_id.as_ref() {
            if !writable_vault_ids.contains(vault_id) {
                account.vault_id = None;
                stripped_account_vaults += 1;
            }
        }
    }

    // Enforce invariant: accounts must always be associated with a vault.
    // Drop any account mutations that don't include a writable vault_id.
    let before_accounts = request.accounts.len();
    request
        .accounts
        .retain(|a| a.vault_id.as_deref().is_some_and(|v| !v.trim().is_empty()));
    stripped_account_vaults += before_accounts.saturating_sub(request.accounts.len());
    let account_ids_synced = request
        .accounts
        .iter()
        .map(|account| account.id.clone())
        .collect::<Vec<_>>();
    let accounts_count = account_ids_synced.len();

    for session in &mut request.sessions {
        if let Some(vault_id) = session.vault_id.as_ref() {
            if !writable_vault_ids.contains(vault_id) {
                session.vault_id = None;
                stripped_session_vaults += 1;
            }
        }
    }

    // Enforce invariant: sessions must always be associated with a vault.
    let before_sessions = request.sessions.len();
    request
        .sessions
        .retain(|s| s.vault_id.as_deref().is_some_and(|v| !v.trim().is_empty()));
    stripped_session_vaults += before_sessions.saturating_sub(request.sessions.len());

    if stripped_account_vaults > 0 || stripped_session_vaults > 0 {
        warn!(
            email = %user.email,
            stripped_account_vaults,
            stripped_session_vaults,
            "Stripped unauthorized vault_id values from user-data push"
        );
    }

    let writable_vault_ids: Vec<String> = writable_vault_ids.into_iter().collect();

    let (server_version, new_stage_transitions) = state
        .db
        .with_workspace_context(&user.email, &writable_vault_ids, async {
            state
                .db
                .resolve_push_account_parents(&mut request, &writable_vault_ids)
                .await?;
            state
                .db
                .upsert_user_data(&user.email, &request, &writable_vault_ids)
                .await
        })
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to upsert user data");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to save user data".to_string(),
            }
        })?;

    // Log mutations for catch-up (protocol-grade incremental sync)
    // Best-effort: failures here should not fail the push.
    let server_ts = chrono::Utc::now().timestamp_millis();
    let server_updated_at = server_ts / 1000;

    // Helper: log + notify (user scope)
    async fn log_user_msg(
        db: &crate::db::CloudDB,
        email: &str,
        server_seq: i64,
        msg: &SyncMessage,
    ) {
        if let Ok(message_json) = serde_json::to_string(msg) {
            let _ = db
                .log_realtime_mutation("user", None, email, server_seq, &message_json)
                .await;
            let _ = db.notify_realtime_broadcast(email, &message_json).await;
        }
    }

    // Helper: log + notify (vault scope)
    async fn log_vault_msg(
        db: &crate::db::CloudDB,
        email: &str,
        vault_id: &str,
        server_seq: i64,
        msg: &SyncMessage,
    ) {
        if let Ok(message_json) = serde_json::to_string(msg) {
            let _ = db
                .log_realtime_mutation("vault", Some(vault_id), email, server_seq, &message_json)
                .await;
            let _ = db
                .notify_realtime_broadcast_scope("vault", None, Some(vault_id), &message_json)
                .await;
        }
    }

    for account in &request.accounts {
        let canonical_account = match state.db.get_account_by_id(&user.email, &account.id).await {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, account_id = %account.id, "Failed to load canonical account after upsert");
                None
            }
        };

        let Some(canonical_account) = canonical_account else {
            continue;
        };

        if canonical_account.updated_at != account.updated_at
            || canonical_account.name != account.name
            || canonical_account.domain != account.domain
            || canonical_account.industry != account.industry
            || canonical_account.stage != account.stage
            || canonical_account.disqualified_reason != account.disqualified_reason
            || canonical_account.estimated_deal_size != account.estimated_deal_size
            || canonical_account.priority != account.priority
            || canonical_account.people_overrides != account.people_overrides
            || canonical_account.custom_properties != account.custom_properties
            || canonical_account.assignees != account.assignees
            || canonical_account.vault_id != account.vault_id
        {
            tracing::debug!(
                account_id = %account.id,
                incoming_updated_at = account.updated_at,
                canonical_updated_at = canonical_account.updated_at,
                incoming_assignees = ?account.assignees,
                canonical_assignees = ?canonical_account.assignees,
                "Skipping account realtime mutation because incoming push did not win DB conflict resolution"
            );
            continue;
        }

        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountMutation {
                action: MutationAction::Update,
                id: canonical_account.id.clone(),
                data: Some(AccountData {
                    name: canonical_account.name.clone(),
                    slug: canonical_account.slug.clone().unwrap_or_default(),
                    domain: canonical_account.domain.clone(),
                    industry: canonical_account.industry.clone(),
                    stage: canonical_account.stage.clone(),
                    disqualified_reason: canonical_account.disqualified_reason.clone(),
                    estimated_deal_size: canonical_account.estimated_deal_size,
                    priority: canonical_account.priority.clone(),
                    people_overrides: canonical_account.people_overrides.clone(),
                    custom_properties: canonical_account.custom_properties.clone(),
                    assignees: canonical_account.assignees.clone(),
                    vault_id: canonical_account.vault_id.clone(),
                    created_at: canonical_account.created_at,
                    updated_at: canonical_account.updated_at,
                }),
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let message = SyncMessage::Account(mutation);
            log_user_msg(&state.db, &user.email, server_seq, &message).await;

            if let Some(vault_id) = canonical_account
                .vault_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                log_vault_msg(&state.db, &user.email, vault_id, server_seq, &message).await;
            }
        }
    }

    // Broadcast any server-authored stage transitions produced by the account
    // upserts above. These are append-only; we always send them as Create.
    for transition in &new_stage_transitions {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountStageTransitionMutation {
                action: MutationAction::Create,
                id: transition.id.clone(),
                data: Some(AccountStageTransitionData {
                    account_id: transition.account_id.clone(),
                    from_stage: transition.from_stage.clone(),
                    to_stage: transition.to_stage.clone(),
                    transitioned_at: transition.transitioned_at,
                    vault_id: transition.vault_id.clone(),
                }),
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let message = SyncMessage::AccountStageTransition(mutation);
            log_user_msg(&state.db, &user.email, server_seq, &message).await;
            if let Some(vault_id) = transition
                .vault_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                log_vault_msg(&state.db, &user.email, vault_id, server_seq, &message).await;
            }
        }
    }

    for note in &request.account_notes {
        let canonical_note = match state.db.get_account_note_by_id(&user.email, &note.id).await {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, note_id = %note.id, "Failed to load canonical account note after upsert");
                None
            }
        };

        let Some(canonical_note) = canonical_note else {
            continue;
        };

        // Publish the saved state, as session notes do below. JSONB can reorder
        // CRDT metadata, and field-level merges can retain newer fields or clocks
        // from another device. Neither means this note should be omitted from
        // realtime/catch-up sync. Even a stale replay sends the canonical state,
        // never the rejected incoming values.
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountNoteMutation {
                action: MutationAction::Update,
                id: canonical_note.id.clone(),
                data: Some(AccountNoteData {
                    account_id: canonical_note.account_id,
                    title: canonical_note.title,
                    content: canonical_note.content,
                    crdt_state: canonical_note.crdt_state,
                    created_at: canonical_note.created_at,
                    updated_at: canonical_note.updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountNote(mutation),
            )
            .await;
        }
    }

    for comment in &request.account_comments {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountCommentMutation {
                action: MutationAction::Update,
                id: comment.id.clone(),
                data: Some(AccountCommentData {
                    account_id: comment.account_id.clone(),
                    parent_id: comment.parent_id.clone(),
                    author_email: comment.author_email.clone(),
                    content: comment.content.clone(),
                    created_at: comment.created_at,
                    updated_at: comment.updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountComment(mutation),
            )
            .await;
        }
    }

    for task in &request.account_tasks {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountTaskMutation {
                action: MutationAction::Update,
                id: task.id.clone(),
                data: Some(AccountTaskData {
                    vault_id: task.vault_id.clone(),
                    account_id: task.account_id.clone(),
                    title: task.title.clone(),
                    details: task.details.clone(),
                    due_date: task.due_date.clone(),
                    status: task.status.clone(),
                    completed: task.completed,
                    assignees: task.assignees.clone(),
                    crdt_state: task.crdt_state.clone(),
                    created_at: task.created_at,
                    updated_at: task.updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountTask(mutation),
            )
            .await;
        }
    }

    for session in &request.sessions {
        let Some(vault_id) = session
            .vault_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
        else {
            warn!(session_id = %session.id, email = %user.email, "Skipping session mutation without vault_id");
            continue;
        };

        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionMutation {
                action: MutationAction::Update,
                id: session.id.clone(),
                data: Some(SessionData {
                    account_id: session.account_id.clone(),
                    owner_email: Some(user.email.clone()),
                    title: session.title.clone(),
                    slug: session.slug.clone(),
                    created_at: session.created_at,
                    ended_at: session.ended_at,
                    total_duration: session.total_duration,
                    metadata: session.metadata.clone(),
                    calendar_event_id: session.calendar_event_id.clone(),
                    calendar_event_status: session.calendar_event_status.clone(),
                    calendar_event_summary: session.calendar_event_summary.clone(),
                    calendar_event_start: session.calendar_event_start.clone(),
                    calendar_event_end: session.calendar_event_end.clone(),
                    meeting_class: session.meeting_class.clone(),
                    vault_id: vault_id.clone(),
                    updated_at: session.updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let user_msg = SyncMessage::Session(mutation.clone());
            log_user_msg(&state.db, &user.email, server_seq, &user_msg).await;

            // Also log as vault-scoped if session is shared via vault
            if let Ok(json) = serde_json::to_string(&SyncMessage::Session(mutation)) {
                let _ = state
                    .db
                    .log_realtime_mutation("vault", Some(&vault_id), &user.email, server_seq, &json)
                    .await;
                let _ = state
                    .db
                    .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &json)
                    .await;
            }
        }
    }

    for note in &request.session_notes {
        let canonical_note = match state
            .db
            .get_session_note_by_identity(&note.id, note.session_id.as_deref(), &writable_vault_ids)
            .await
        {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, note_id = %note.id, "Failed to load canonical session note after upsert");
                None
            }
        };

        let Some(canonical_note) = canonical_note else {
            continue;
        };

        let Some(session_id) = canonical_note.session_id.as_deref() else {
            continue;
        };
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionNoteMutation {
                action: MutationAction::Update,
                id: canonical_note.id.clone(),
                data: Some(SessionNoteData {
                    session_id: session_id.to_string(),
                    title: canonical_note.title,
                    content: canonical_note.content,
                    crdt_state: canonical_note.crdt_state,
                    created_at: canonical_note.created_at,
                    updated_at: canonical_note.updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::SessionNote(mutation),
            )
            .await;
        }
    }

    for t in &request.transcriptions {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = TranscriptionMutation {
                action: MutationAction::Update,
                id: t.id.clone(),
                data: Some(TranscriptionData {
                    session_id: t.session_id.clone(),
                    speaker: t.speaker.clone(),
                    content: t.content.clone(),
                    timestamp: t.timestamp,
                    updated_at: server_updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::Transcription(mutation),
            )
            .await;
        }
    }

    for r in &request.pinned_resources {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = PinnedResourceMutation {
                action: MutationAction::Update,
                id: r.id.clone(),
                data: Some(PinnedResourceData {
                    session_id: r.session_id.clone(),
                    account_id: r.account_id.clone(),
                    resource_type: r.resource_type.clone(),
                    title: r.title.clone(),
                    content: r.content.clone(),
                    url: r.url.clone(),
                    timestamp: r.timestamp,
                    updated_at: server_updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::PinnedResource(mutation),
            )
            .await;
        }
    }

    for person in &request.people {
        let canonical_person = match state
            .db
            .get_person_by_email(&person.vault_id, &person.canonical_email)
            .await
        {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, person_id = %person.id, "Failed to load canonical person after upsert");
                None
            }
        };

        let Some((
            canonical_person_id,
            canonical_email,
            canonical_name,
            canonical_title,
            canonical_is_internal,
            canonical_internal_user_email,
            canonical_created_at,
            canonical_updated_at,
        )) = canonical_person
        else {
            continue;
        };

        if canonical_updated_at != person.updated_at
            || canonical_email != person.canonical_email
            || canonical_name != person.name
            || canonical_title != person.title
            || canonical_is_internal != person.is_internal
            || canonical_internal_user_email != person.internal_user_email
        {
            tracing::debug!(
                person_id = %person.id,
                incoming_updated_at = person.updated_at,
                canonical_updated_at = canonical_updated_at,
                "Skipping person realtime mutation because incoming push did not win DB conflict resolution"
            );
            continue;
        }

        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = PersonMutation {
                action: MutationAction::Update,
                id: canonical_person_id.clone(),
                data: Some(PersonData {
                    person_identity: None,
                    vault_id: person.vault_id.clone(),
                    canonical_email,
                    name: canonical_name,
                    title: canonical_title,
                    is_internal: canonical_is_internal,
                    internal_user_email: canonical_internal_user_email,
                    created_at: canonical_created_at,
                    updated_at: canonical_updated_at,
                }),
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let message = SyncMessage::Person(mutation);
            log_vault_msg(
                &state.db,
                &user.email,
                &person.vault_id,
                server_seq,
                &message,
            )
            .await;
        }
    }

    for link in &request.account_people {
        let canonical_link = match state.db.get_account_person_by_id(&link.id).await {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, account_person_id = %link.id, "Failed to load canonical account_person after upsert");
                None
            }
        };

        let Some((
            canonical_id,
            vault_id,
            account_id,
            person_id,
            override_role,
            created_at,
            updated_at,
        )) = canonical_link
        else {
            continue;
        };

        if updated_at != link.updated_at
            || vault_id != link.vault_id
            || account_id != link.account_id
            || person_id != link.person_id
            || override_role != link.override_role
        {
            tracing::debug!(
                account_person_id = %link.id,
                incoming_updated_at = link.updated_at,
                canonical_updated_at = updated_at,
                "Skipping account_person realtime mutation because incoming push did not win DB conflict resolution"
            );
            continue;
        }

        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountPersonMutation {
                action: MutationAction::Update,
                id: canonical_id,
                data: Some(AccountPersonData {
                    vault_id: vault_id.clone(),
                    account_id,
                    person_id,
                    override_role,
                    created_at,
                    updated_at,
                }),
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let message = SyncMessage::AccountPerson(mutation);
            log_vault_msg(&state.db, &user.email, &vault_id, server_seq, &message).await;
        }
    }

    for link in &request.session_people {
        let canonical_link = match state.db.get_session_person_by_id(&link.id).await {
            Ok(value) => value,
            Err(e) => {
                warn!(error = %e, session_person_id = %link.id, "Failed to load canonical session_person after upsert");
                None
            }
        };

        let Some((
            canonical_id,
            vault_id,
            session_id,
            person_id,
            response_status,
            is_self,
            attendees_omitted,
            source_event_id,
            created_at,
            updated_at,
        )) = canonical_link
        else {
            continue;
        };

        if updated_at != link.updated_at
            || vault_id != link.vault_id
            || session_id != link.session_id
            || person_id != link.person_id
            || response_status != link.response_status
            || is_self != link.is_self
            || attendees_omitted != link.attendees_omitted
            || source_event_id != link.source_event_id
        {
            tracing::debug!(
                session_person_id = %link.id,
                incoming_updated_at = link.updated_at,
                canonical_updated_at = updated_at,
                "Skipping session_person realtime mutation because incoming push did not win DB conflict resolution"
            );
            continue;
        }

        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionPersonMutation {
                action: MutationAction::Update,
                id: canonical_id,
                data: Some(SessionPersonData {
                    vault_id: vault_id.clone(),
                    session_id,
                    person_id,
                    response_status,
                    is_self,
                    attendees_omitted,
                    source_event_id,
                    created_at,
                    updated_at,
                }),
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            let message = SyncMessage::SessionPerson(mutation);
            log_vault_msg(&state.db, &user.email, &vault_id, server_seq, &message).await;
        }
    }

    for id in &request.deleted_account_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::Account(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_note_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountNoteMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountNote(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_comment_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountCommentMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountComment(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_task_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountTaskMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::AccountTask(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_session_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };

            let msg = SyncMessage::Session(mutation);
            log_user_msg(&state.db, &user.email, server_seq, &msg).await;

            // If this session is vault-scoped, also log to the vault so other members see deletes.
            let vault_id: Option<String> = sqlx::query_scalar(
                "SELECT vault_id FROM vault_sessions WHERE id = $1 ORDER BY updated_at DESC LIMIT 1",
            )
            .bind(id)
            .fetch_optional(state.db.get_pool())
            .await
            .ok()
            .flatten();

            if let Some(vault_id) = vault_id {
                if !vault_id.is_empty() {
                    if let Ok(message_json) = serde_json::to_string(&msg) {
                        let _ = state
                            .db
                            .log_realtime_mutation(
                                "vault",
                                Some(&vault_id),
                                &user.email,
                                server_seq,
                                &message_json,
                            )
                            .await;
                        let _ = state
                            .db
                            .notify_realtime_broadcast_scope(
                                "vault",
                                None,
                                Some(&vault_id),
                                &message_json,
                            )
                            .await;
                    }
                }
            }
        }
    }

    for id in &request.deleted_session_note_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionNoteMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::SessionNote(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_transcription_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = TranscriptionMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::Transcription(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_pinned_resource_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = PinnedResourceMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            log_user_msg(
                &state.db,
                &user.email,
                server_seq,
                &SyncMessage::PinnedResource(mutation),
            )
            .await;
        }
    }

    for id in &request.deleted_person_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = PersonMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            if let Ok(Some(vault_id)) = state.db.get_person_vault_id(id).await {
                let message = SyncMessage::Person(mutation);
                log_vault_msg(&state.db, &user.email, &vault_id, server_seq, &message).await;
            }
        }
    }

    for id in &request.deleted_account_person_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = AccountPersonMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            if let Ok(Some(vault_id)) = state.db.get_account_person_vault_id(id).await {
                let message = SyncMessage::AccountPerson(mutation);
                log_vault_msg(&state.db, &user.email, &vault_id, server_seq, &message).await;
            }
        }
    }

    for id in &request.deleted_session_person_ids {
        if let Ok(server_seq) = state.db.next_realtime_sequence().await {
            let mutation = SessionPersonMutation {
                action: MutationAction::Delete,
                id: id.clone(),
                data: None,
                mutation_id: None,
                device_id: request.device_id.clone(),
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            };
            if let Ok(Some(vault_id)) = state.db.get_session_person_vault_id(id).await {
                let message = SyncMessage::SessionPerson(mutation);
                log_vault_msg(&state.db, &user.email, &vault_id, server_seq, &message).await;
            }
        }
    }

    info!(
        email = %user.email,
        accounts = accounts_count,
        notes = notes_count,
        sessions = sessions_count,
        "User data pushed successfully"
    );

    Ok(Json(UserDataPushResponse {
        success: true,
        server_version,
        accounts_synced: accounts_count,
        account_ids_synced,
        notes_synced: notes_count,
        sessions_synced: sessions_count,
        session_notes_synced: session_notes_count,
        transcriptions_synced: transcriptions_count,
        pinned_resources_synced: pinned_resources_count,
    }))
}

// ============================================================================
// Vault Sessions Sync (for vault-scoped session sharing)
// ============================================================================

/// Response for vault sessions pull
#[derive(Debug, Serialize)]
pub struct VaultSessionsResponse {
    pub sessions: Vec<crate::db::CloudSession>,
    pub deleted_ids: Vec<String>,
    pub server_version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_sessions: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_deleted: Option<i64>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<i64>,
}

/// Query parameters for vault sessions pull endpoint
#[derive(Debug, Deserialize)]
pub struct VaultSessionsPullQuery {
    /// Timestamp of last sync (0 for full sync)
    #[serde(default)]
    pub since: i64,
    /// Maximum number of sessions/deletes to return (default: 500, max: 1000)
    #[serde(default)]
    pub limit: Option<i64>,
    /// Offset for pagination (default: 0)
    #[serde(default)]
    pub offset: Option<i64>,
}

/// GET /api/sync/vault/:vault_id/sessions - Pull sessions visible to this user for a vault.
/// Sessions default to owner-only visibility; explicit session shares widen access.
pub async fn pull_vault_sessions(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Query(query): Query<VaultSessionsPullQuery>,
) -> Result<Json<VaultSessionsResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        since = query.since,
        "Pull vault sessions request"
    );

    // Check if user can access this vault
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        });
    }

    // Apply pagination limits (default 500, max 1000)
    let limit = query.limit.unwrap_or(500).min(1000);
    let offset = query.offset.unwrap_or(0);

    let total_sessions = state
        .db
        .count_visible_vault_sessions_since(&vault_id, &user.email, query.since, false)
        .await
        .unwrap_or(0);
    let total_deleted = state
        .db
        .count_visible_vault_sessions_since(&vault_id, &user.email, query.since, true)
        .await
        .unwrap_or(0);

    let sessions = state
        .db
        .get_visible_vault_sessions_since_page(&vault_id, &user.email, query.since, limit, offset)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to get vault sessions");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve vault sessions".to_string(),
            }
        })?;

    let deleted_ids = state
        .db
        .get_visible_deleted_vault_sessions_since_page(
            &vault_id,
            &user.email,
            query.since,
            limit,
            offset,
        )
        .await
        .unwrap_or_default();

    // Get server version (max updated_at for this vault since `since`, including deletes)
    let server_version = state
        .db
        .get_visible_vault_sessions_server_version(&vault_id, &user.email, query.since)
        .await
        .unwrap_or(query.since);

    let next_offset = offset.saturating_add(limit);
    let has_more = next_offset < total_sessions || next_offset < total_deleted;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        sessions = sessions.len(),
        deleted = deleted_ids.len(),
        "Returning vault sessions"
    );

    Ok(Json(VaultSessionsResponse {
        sessions,
        deleted_ids,
        server_version,
        total_sessions: Some(total_sessions),
        total_deleted: Some(total_deleted),
        has_more,
        next_offset: if has_more { Some(next_offset) } else { None },
    }))
}

// ============================================================================
// Vault Vocabulary & Acronyms Sync
// ============================================================================

/// GET /api/sync/vault/:vault_id/terms - Get vocabulary and acronyms for a vault
pub async fn get_org_terms(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
) -> Result<Json<crate::db::OrgTermsSync>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        "Get vault terms request"
    );

    // Check if user has read access to this vault
    let can_read = state
        .db
        .can_read_vault(&vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault read permission");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_read {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        });
    }

    let terms = state.db.get_vault_terms(&vault_id).await.map_err(|e| {
        warn!(error = %e, "Failed to get vault terms");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to retrieve vault terms".to_string(),
        }
    })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        vocabulary_count = terms.vocabulary.terms.len(),
        acronyms_count = terms.acronyms.entries.len(),
        "Returning vault terms"
    );

    Ok(Json(terms))
}

/// POST /api/sync/vault/:vault_id/vocabulary - Update vocabulary for a vault
pub async fn update_org_vocabulary(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<crate::db::UpdateOrgVocabularyRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        terms_count = request.terms.len(),
        "Update vault vocabulary request"
    );

    // Check if user has write access to this vault
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write permission");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write access to this vault".to_string(),
        });
    }

    let org_id: Option<String> = state
        .db
        .get_vault_basic_info(&vault_id)
        .await
        .ok()
        .flatten()
        .and_then(|(_name, org_id, _logo_url, _updated_at)| org_id);

    let server_version = state
        .db
        .upsert_vault_vocabulary(&vault_id, org_id.as_deref(), &request.terms, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to update vault vocabulary");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update vault vocabulary".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        terms_count = request.terms.len(),
        "Vault vocabulary updated"
    );

    let mut response_server_seq: Option<i64> = None;
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        response_server_seq = Some(server_seq);
        let server_ts = chrono::Utc::now().timestamp_millis();
        let mutation = SyncMessage::VaultVocabulary(OrgVocabularyMutation {
            action: MutationAction::Update,
            org_id: org_id.unwrap_or_default(),
            vault_id: Some(vault_id.clone()),
            data: Some(OrgVocabularyData {
                terms: request.terms.clone(),
                updated_at: server_version,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });
        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(&vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!(
            "Successfully updated {} vocabulary terms",
            request.terms.len()
        ),
        server_version,
        server_seq: response_server_seq,
        affected_count: request.terms.len(),
    }))
}

/// POST /api/sync/vault/:vault_id/acronyms - Update acronyms for a vault
pub async fn update_org_acronyms(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(vault_id): Path<String>,
    Json(request): Json<crate::db::UpdateOrgAcronymsRequest>,
) -> Result<Json<MutationResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %vault_id,
        acronyms_count = request.entries.len(),
        "Update vault acronyms request"
    );

    // Check if user has write access to this vault
    let can_write = state
        .db
        .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write permission");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to validate vault permissions".to_string(),
            }
        })?;

    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write access to this vault".to_string(),
        });
    }

    let org_id: Option<String> = state
        .db
        .get_vault_basic_info(&vault_id)
        .await
        .ok()
        .flatten()
        .and_then(|(_name, org_id, _logo_url, _updated_at)| org_id);

    let server_version = state
        .db
        .upsert_vault_acronyms(&vault_id, org_id.as_deref(), &request.entries, &user.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to update vault acronyms");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update vault acronyms".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %vault_id,
        acronyms_count = request.entries.len(),
        "Vault acronyms updated"
    );

    let mut response_server_seq: Option<i64> = None;
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        response_server_seq = Some(server_seq);
        let server_ts = chrono::Utc::now().timestamp_millis();
        let entries: Vec<ida_sync::OrgAcronymEntry> = request
            .entries
            .iter()
            .map(|entry| ida_sync::OrgAcronymEntry {
                acronym: entry.acronym.clone(),
                expansion: entry.expansion.clone(),
                created_by: entry.created_by.clone(),
                updated_at: entry.updated_at,
            })
            .collect();
        let mutation = SyncMessage::VaultAcronyms(OrgAcronymsMutation {
            action: MutationAction::Update,
            org_id: org_id.unwrap_or_default(),
            vault_id: Some(vault_id.clone()),
            data: Some(OrgAcronymsData {
                entries,
                updated_at: server_version,
            }),
            mutation_id: None,
            device_id: None,
            client_ts: None,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });
        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(&vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(&vault_id), &message_json)
                .await;
        }
    }

    Ok(Json(MutationResponse {
        success: true,
        message: format!("Successfully updated {} acronyms", request.entries.len()),
        server_version,
        server_seq: response_server_seq,
        affected_count: request.entries.len(),
    }))
}

// ============================================================================
// Full Sync Endpoint
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct FullSyncRequest {
    pub vault_id: String,
}

/// POST /api/sync/full - Full sync for a single vault.
///
/// Returns all visible entities (accounts, sessions, notes, transcriptions,
/// pinned resources, talk tracks) for the given vault, plus the current head
/// `server_seq` so the client can resume delta sync via the realtime WebSocket.
pub async fn full_sync(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<FullSyncRequest>,
) -> Result<Json<crate::db::FullSyncResponse>, AuthError> {
    debug!(
        email = %user.email,
        vault_id = %request.vault_id,
        "Full sync request"
    );

    // Check if user can access this vault
    let can_read = state
        .db
        .can_read_vault(&request.vault_id, &user.email, &user.org_ids)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_read {
        warn!(
            email = %user.email,
            vault_id = %request.vault_id,
            "User attempted full sync on unauthorized vault"
        );
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have permission to access this vault".to_string(),
        });
    }

    let workspace_ids = [request.vault_id.clone()];
    let data = state
        .db
        .with_workspace_context(
            &user.email,
            &workspace_ids,
            state
                .db
                .get_full_sync_for_vault(&request.vault_id, &user.email, false),
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to get full sync data");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to retrieve vault data".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        vault_id = %request.vault_id,
        accounts = data.accounts.len(),
        sessions = data.sessions.len(),
        session_notes = data.session_notes.len(),
        transcriptions = data.transcriptions.len(),
        pinned_resources = data.pinned_resources.len(),
        talk_tracks = data.talk_tracks.len(),
        server_seq = data.server_seq,
        "Returning full sync data"
    );

    Ok(Json(data))
}

/// GET /api/sync/vault/by-slug/:slug - Resolve vault by slug
pub async fn resolve_vault_by_slug(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(slug): Path<String>,
) -> Result<Json<CloudVaultInfo>, AuthError> {
    // Look up vault_id by slug
    let vault_id: Option<String> =
        sqlx::query_scalar("SELECT vault_id FROM vaults WHERE slug = $1 AND deleted_at IS NULL")
            .bind(&slug)
            .fetch_optional(state.db.get_pool())
            .await
            .map_err(|e| AuthError {
                error: "db_error".to_string(),
                message: format!("Failed to resolve slug: {}", e),
            })?;

    let vault_id = vault_id.ok_or_else(|| AuthError {
        error: "not_found".to_string(),
        message: "Vault not found".to_string(),
    })?;

    accessible_vault_info(&state, &user, &vault_id).await
}

pub(crate) async fn accessible_vault_info(
    state: &AuthState,
    user: &AuthenticatedUser,
    vault_id: &str,
) -> Result<Json<CloudVaultInfo>, AuthError> {
    let vaults = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .map_err(|e| AuthError {
            error: "db_error".to_string(),
            message: format!("Failed to list vaults: {}", e),
        })?;

    vaults
        .into_iter()
        .find(|v| v.vault_id == vault_id)
        .ok_or_else(|| AuthError {
            error: "forbidden".to_string(),
            message: "You don't have access to this vault".to_string(),
        })
        .map(Json)
}

/// Fetch the `<title>` of a remote web page.
async fn fetch_page_title(
    _user: AuthenticatedUser,
    Query(params): Query<FetchPageTitleQuery>,
) -> Result<String, AuthError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| AuthError {
            error: "internal".to_string(),
            message: format!("HTTP client error: {e}"),
        })?;

    let resp = client
        .get(&params.url)
        .header("User-Agent", "Mozilla/5.0 (compatible; Ida/1.0)")
        .send()
        .await
        .map_err(|e| AuthError {
            error: "fetch_failed".to_string(),
            message: format!("Failed to fetch URL: {e}"),
        })?;

    let body = resp.text().await.unwrap_or_default();
    let body_lower = body.to_lowercase();

    // Extract <title>...</title> via simple string search
    let title = body_lower
        .find("<title")
        .and_then(|start| {
            let after_tag = body_lower[start..].find('>')?;
            let content_start = start + after_tag + 1;
            let end = body_lower[content_start..].find("</title>")?;
            let raw = body[content_start..content_start + end].trim();
            if raw.is_empty() {
                None
            } else {
                Some(raw.to_string())
            }
        })
        .unwrap_or_else(|| {
            // Fall back to hostname
            reqwest::Url::parse(&params.url)
                .ok()
                .and_then(|u| u.host_str().map(|s| s.to_string()))
                .unwrap_or_else(|| params.url.clone())
        });

    Ok(title)
}

#[derive(Debug, Deserialize)]
struct FetchPageTitleQuery {
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CrawlUrlRequest {
    url: String,
    #[serde(default)]
    max_pages: Option<usize>,
    #[serde(default)]
    use_sitemap: Option<bool>,
    #[serde(default)]
    vault_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CrawledPage {
    url: String,
    title: String,
    content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CrawlUrlResponse {
    pages: Vec<CrawledPage>,
}

fn base_path_for_scope(start_url: &Url) -> String {
    let path = start_url.path();
    if path.is_empty() || path == "/" {
        return "/".to_string();
    }
    if path.ends_with('/') {
        return path.to_string();
    }
    match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(idx) => path[..=idx].to_string(),
        None => "/".to_string(),
    }
}

fn normalize_text_whitespace(input: &str) -> String {
    input
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn extract_title_and_text(html: &str) -> (String, String) {
    let doc = Html::parse_document(html);
    let title_selector = Selector::parse("title").expect("valid title selector");
    let body_selector = Selector::parse("body").expect("valid body selector");

    let title = doc
        .select(&title_selector)
        .next()
        .map(|node| normalize_text_whitespace(&node.text().collect::<Vec<_>>().join(" ")))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Untitled".to_string());

    let body_text = doc
        .select(&body_selector)
        .next()
        .map(|node| normalize_text_whitespace(&node.text().collect::<Vec<_>>().join(" ")))
        .unwrap_or_default();

    (title, body_text)
}

fn extract_same_scope_links(
    html: &str,
    page_url: &Url,
    host: &str,
    base_path: &str,
    require_base_path: bool,
) -> Vec<Url> {
    let doc = Html::parse_document(html);
    let link_selector = Selector::parse("a[href]").expect("valid link selector");

    let mut links = Vec::new();
    let mut seen = HashSet::new();

    for node in doc.select(&link_selector) {
        let Some(href) = node.value().attr("href") else {
            continue;
        };

        if href.starts_with("mailto:") || href.starts_with("javascript:") {
            continue;
        }

        let Ok(mut resolved) = page_url.join(href) else {
            continue;
        };

        resolved.set_fragment(None);

        if resolved.scheme() != "http" && resolved.scheme() != "https" {
            continue;
        }

        if resolved.host_str() != Some(host) {
            continue;
        }

        if require_base_path && !resolved.path().starts_with(base_path) {
            continue;
        }

        let key = resolved.as_str().to_string();
        if seen.insert(key) {
            links.push(resolved);
        }
    }

    links
}

/// POST /api/sync/crawl-url - Crawl a documentation URL server-side for web clients.
async fn crawl_url_docs(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<CrawlUrlRequest>,
) -> Result<Json<CrawlUrlResponse>, AuthError> {
    let raw_url = request.url.trim();
    if raw_url.is_empty() {
        return Err(AuthError {
            error: "bad_request".to_string(),
            message: "URL is required".to_string(),
        });
    }

    if !raw_url.starts_with("http://") && !raw_url.starts_with("https://") {
        return Err(AuthError {
            error: "bad_request".to_string(),
            message: "URL must start with http:// or https://".to_string(),
        });
    }

    if let Some(vault_id) = request
        .vault_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        let can_write = state
            .db
            .can_write_vault(vault_id, &user.email, &user.writable_orgs)
            .await
            .map_err(|e| {
                warn!(error = %e, vault_id = %vault_id, "Failed to check vault write access for crawl");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to check vault access".to_string(),
                }
            })?;

        if !can_write {
            return Err(AuthError {
                error: "forbidden".to_string(),
                message: "You don't have write permission for this vault".to_string(),
            });
        }
    }

    let max_pages = request.max_pages.unwrap_or(100).clamp(1, 1000);
    let max_depth: usize = 10;
    let _use_sitemap = request.use_sitemap;

    let start_url = Url::parse(raw_url).map_err(|e| AuthError {
        error: "bad_request".to_string(),
        message: format!("Invalid URL: {e}"),
    })?;

    let host = start_url.host_str().ok_or_else(|| AuthError {
        error: "bad_request".to_string(),
        message: "URL must include a hostname".to_string(),
    })?;

    let base_path = base_path_for_scope(&start_url);
    let require_base_path = true;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| AuthError {
            error: "internal".to_string(),
            message: format!("HTTP client error: {e}"),
        })?;

    let mut visited = HashSet::new();
    let mut queue: VecDeque<(Url, usize)> = VecDeque::new();
    queue.push_back((start_url.clone(), 0));

    let mut pages = Vec::new();

    while let Some((url, depth)) = queue.pop_front() {
        if pages.len() >= max_pages {
            break;
        }

        let normalized = url.as_str().to_string();
        if !visited.insert(normalized) {
            continue;
        }

        let response = match client
            .get(url.as_str())
            .header("User-Agent", "Ida Documentation Crawler/1.0")
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                debug!(error = %err, page_url = %url, "Skipping URL fetch failure during crawl");
                continue;
            }
        };

        if !response.status().is_success() {
            continue;
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("");

        if !content_type.contains("text/html") && !content_type.contains("application/xhtml+xml") {
            continue;
        }

        let html = match response.text().await {
            Ok(body) => body,
            Err(err) => {
                debug!(error = %err, page_url = %url, "Skipping URL body parse failure during crawl");
                continue;
            }
        };

        let (mut title, content) = extract_title_and_text(&html);
        if title == "Untitled" {
            title = url.host_str().unwrap_or("Untitled").to_string();
        }

        if !content.is_empty() {
            pages.push(CrawledPage {
                url: url.as_str().to_string(),
                title,
                content,
            });
        }

        if depth >= max_depth {
            continue;
        }

        for next_url in extract_same_scope_links(&html, &url, host, &base_path, require_base_path) {
            if !visited.contains(next_url.as_str()) {
                queue.push_back((next_url, depth + 1));
            }
        }
    }

    if pages.is_empty() {
        return Err(AuthError {
            error: "fetch_failed".to_string(),
            message: "No readable HTML content found for this URL".to_string(),
        });
    }

    Ok(Json(CrawlUrlResponse { pages }))
}

// ============================================================================
// Talk Track HTTP Push (fallback when WebSocket is unavailable)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct TalkTrackPushRequest {
    pub vault_id: String,
    pub action: String,
    pub id: String,
    #[serde(default)]
    pub data: Option<TalkTrackPushData>,
    #[serde(default)]
    pub mutation_id: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub client_ts: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct TalkTrackPushData {
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub crdt_state: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[allow(dead_code)]
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
pub struct TalkTrackPushResponse {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
}

/// POST /api/sync/talk-tracks/push - Push a talk track mutation via HTTP fallback
pub async fn push_talk_track(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<TalkTrackPushRequest>,
) -> Result<Json<TalkTrackPushResponse>, AuthError> {
    let vault_id = request.vault_id.trim();
    if vault_id.is_empty() {
        return Err(AuthError {
            error: "bad_request".to_string(),
            message: "vault_id is required".to_string(),
        });
    }

    let can_write = state
        .db
        .can_write_vault(vault_id, &user.email, &user.writable_orgs)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to check vault write access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to check vault access".to_string(),
            }
        })?;

    if !can_write {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You don't have write permission for this vault".to_string(),
        });
    }

    let action: MutationAction = match request.action.as_str() {
        "create" => MutationAction::Create,
        "update" => MutationAction::Update,
        "delete" => MutationAction::Delete,
        other => {
            warn!(action = %other, "Invalid talk track push action");
            return Err(AuthError {
                error: "bad_request".to_string(),
                message: format!("Unsupported action: {other}"),
            });
        }
    };

    let server_ts = chrono::Utc::now().timestamp_millis();
    let server_updated_at = server_ts / 1000;

    // Build the TalkTrackData for both DB persistence and mutation log
    let talk_track_data: Option<TalkTrackData> = match action {
        MutationAction::Create | MutationAction::Update => {
            let data = request.data.ok_or_else(|| AuthError {
                error: "bad_request".to_string(),
                message: "data is required for create/update".to_string(),
            })?;

            let ttd = TalkTrackData {
                title: data.title,
                content: data.content,
                icon: data.icon,
                sort_order: data.sort_order,
                vault_id: Some(vault_id.to_string()),
                crdt_state: data.crdt_state,
                created_at: data.created_at,
                updated_at: server_updated_at,
            };

            let workspace_ids = [vault_id.to_string()];
            state
                .db
                .with_workspace_context(
                    &user.email,
                    &workspace_ids,
                    state.db.upsert_talk_track(
                        &user.email,
                        &request.id,
                        &ttd.title,
                        &ttd.content,
                        ttd.icon.as_deref(),
                        ttd.sort_order,
                        Some(vault_id),
                        ttd.crdt_state.as_deref(),
                        request.device_id.as_deref(),
                        ttd.created_at,
                        server_updated_at,
                    ),
                )
                .await
                .map_err(|e| {
                    warn!(error = %e, "Failed to upsert talk track via HTTP");
                    AuthError {
                        error: "db_error".to_string(),
                        message: "Failed to save talk track".to_string(),
                    }
                })?;

            Some(ttd)
        }
        MutationAction::Delete => {
            let workspace_ids = [vault_id.to_string()];
            state
                .db
                .with_workspace_context(
                    &user.email,
                    &workspace_ids,
                    state
                        .db
                        .delete_talk_track(&user.email, &request.id, server_updated_at),
                )
                .await
                .map_err(|e| {
                    warn!(error = %e, "Failed to delete talk track via HTTP");
                    AuthError {
                        error: "db_error".to_string(),
                        message: "Failed to delete talk track".to_string(),
                    }
                })?;
            None
        }
    };

    // Log mutation for catch-up so other clients receive it
    let mut response_server_seq: Option<i64> = None;
    if let Ok(server_seq) = state.db.next_realtime_sequence().await {
        response_server_seq = Some(server_seq);

        let mutation = SyncMessage::TalkTrack(TalkTrackMutation {
            action,
            id: request.id.clone(),
            data: talk_track_data,
            mutation_id: request.mutation_id.clone(),
            device_id: request.device_id.clone(),
            client_ts: request.client_ts,
            origin_connection_id: None,
            server_seq: Some(server_seq),
            server_ts: Some(server_ts),
        });

        if let Ok(message_json) = serde_json::to_string(&mutation) {
            let _ = state
                .db
                .log_realtime_mutation(
                    "vault",
                    Some(vault_id),
                    &user.email,
                    server_seq,
                    &message_json,
                )
                .await;
            let _ = state
                .db
                .notify_realtime_broadcast_scope("vault", None, Some(vault_id), &message_json)
                .await;
        }
    }

    info!(
        email = %user.email,
        vault_id = %vault_id,
        action = %request.action,
        talk_track_id = %request.id,
        "Talk track pushed via HTTP fallback"
    );

    Ok(Json(TalkTrackPushResponse {
        success: true,
        server_seq: response_server_seq,
    }))
}

#[derive(Clone, Copy, Debug)]
enum WorkspacePermission {
    Read,
    Write,
    Admin,
    Delete,
}

fn required_workspace_permission(method: &Method, path: &str) -> WorkspacePermission {
    if path.ends_with("/comment-emails") || path.ends_with("/domain-join") {
        return WorkspacePermission::Admin;
    }
    if path.ends_with("/delete") || path.ends_with("/restore") {
        return WorkspacePermission::Delete;
    }
    if (path.contains("/members") || path.ends_with("/navigation")) && method != Method::GET {
        return WorkspacePermission::Admin;
    }
    if path.contains("/shares") {
        // Share visibility itself is restricted to workspace writers today.
        return WorkspacePermission::Write;
    }
    if method == Method::GET
        || path.ends_with("/check")
        || path.ends_with("/search")
        || path.ends_with("/chunks/fetch")
        || path.ends_with("/images/resolve")
    {
        return WorkspacePermission::Read;
    }
    WorkspacePermission::Write
}

/// The single HTTP boundary for every route whose path contains a workspace ID.
/// Authentication and permission checks happen before any handler database work,
/// then RLS context remains active for the complete downstream future.
async fn workspace_authorization_boundary(
    State(state): State<Arc<AuthState>>,
    Path(path_params): Path<std::collections::HashMap<String, String>>,
    user: AuthenticatedUser,
    mut request: Request<axum::body::Body>,
    next: Next,
) -> Result<Response, AuthError> {
    let vault_id = path_params
        .get("vault_id")
        .cloned()
        .ok_or_else(|| AuthError {
            error: "invalid_request".to_string(),
            message: "Workspace route is missing vault_id".to_string(),
        })?;
    let permission = required_workspace_permission(request.method(), request.uri().path());
    let authorized = match permission {
        WorkspacePermission::Read => {
            state
                .db
                .can_read_vault(&vault_id, &user.email, &user.org_ids)
                .await
        }
        WorkspacePermission::Write => {
            state
                .db
                .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
                .await
        }
        WorkspacePermission::Admin => state.db.can_admin_vault(&vault_id, &user.email).await,
        WorkspacePermission::Delete => state.db.can_delete_vault(&vault_id, &user.email).await,
    }
    .map_err(|error| {
        warn!(%error, %vault_id, email = %user.email, "Workspace authorization boundary failed");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to validate workspace permissions".to_string(),
        }
    })?;

    if !authorized {
        warn!(%vault_id, email = %user.email, ?permission, "Blocked cross-workspace request");
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You do not have the required permission for this workspace".to_string(),
        });
    }

    request.extensions_mut().insert(user.clone());
    let workspace_ids = [vault_id];
    Ok(state
        .db
        .with_workspace_context(&user.email, &workspace_ids, next.run(request))
        .await)
}

/// Build the sync API router.
pub fn sync_router(state: Arc<AuthState>) -> Router<Arc<AuthState>> {
    let workspace_routes = Router::new()
        .route(
            "/vault/{vault_id}/domain-join",
            get(crate::workspace_domain_join::get_settings)
                .put(crate::workspace_domain_join::update_settings),
        )
        .route(
            "/vault/{vault_id}/comment-emails",
            get(crate::workspace_features::get_comment_emails)
                .put(crate::workspace_features::update_comment_emails),
        )
        .route(
            "/vault/{vault_id}/features",
            get(crate::workspace_features::get_workspace_features),
        )
        .route("/vault/{vault_id}/members", get(list_vault_members))
        .route("/vault/{vault_id}/members", post(upsert_vault_member))
        .route("/vault/{vault_id}/members", delete(remove_vault_member))
        .route(
            "/vault/{vault_id}/navigation",
            get(get_workspace_navigation_config).put(update_workspace_navigation_config),
        )
        .route(
            "/vault/{vault_id}/accounts/merge",
            get(get_account_merge_matches).post(confirm_account_merge),
        )
        .route(
            "/vault/{vault_id}/accounts/resolve-by-domain",
            get(resolve_vault_account_by_domain),
        )
        .route(
            "/vault/{vault_id}/accounts/resolve-by-route",
            get(resolve_vault_account_by_route),
        )
        .route(
            "/vault/{vault_id}/accounts/{account_id}/updates",
            get(get_account_updates),
        )
        .route(
            "/vault/{vault_id}/members/name",
            put(update_vault_member_name),
        )
        .route(
            "/vault/{vault_id}/members/invite",
            post(invite_vault_member),
        )
        .route(
            "/vault/{vault_id}/accounts/{account_id}/shares",
            get(list_account_shares),
        )
        .route(
            "/vault/{vault_id}/accounts/{account_id}/shares",
            post(grant_account_share),
        )
        .route(
            "/vault/{vault_id}/accounts/{account_id}/shares",
            delete(revoke_account_share),
        )
        .route(
            "/vault/{vault_id}/sessions/{session_id}/shares",
            get(list_session_shares),
        )
        .route(
            "/vault/{vault_id}/sessions/{session_id}/shares",
            post(grant_session_share),
        )
        .route(
            "/vault/{vault_id}/sessions/{session_id}/shares",
            delete(revoke_session_share),
        )
        .route(
            "/vault/{vault_id}/sessions/{session_id}/speakers",
            get(crate::transcription_speakers::list).put(crate::transcription_speakers::update),
        )
        .route(
            "/vault/{vault_id}/sessions/{session_id}/speakers/people",
            put(crate::transcription_speakers::update),
        )
        .route(
            "/vault/{vault_id}/talk-tracks/{talk_track_id}/shares",
            get(list_talk_track_shares),
        )
        .route(
            "/vault/{vault_id}/talk-tracks/{talk_track_id}/shares",
            post(grant_talk_track_share),
        )
        .route(
            "/vault/{vault_id}/talk-tracks/{talk_track_id}/shares",
            delete(revoke_talk_track_share),
        )
        .route("/vault/{vault_id}", get(pull_vault))
        .route("/vault/{vault_id}", post(push_vault))
        .route("/vault/{vault_id}/sources", get(list_vault_sources))
        .route(
            "/vault/{vault_id}/source/{source_id}/chunks",
            get(pull_vault_source_chunks),
        )
        .route("/vault/{vault_id}/chunks/fetch", post(fetch_vault_chunks))
        .route("/vault/{vault_id}/search", post(search_vault_chunks))
        .route("/vault/{vault_id}/check", post(check_vault_chunks))
        .route("/vault/{vault_id}/delete", post(soft_delete_vault))
        .route("/vault/{vault_id}/restore", post(restore_deleted_vault))
        .route("/vault/{vault_id}/sessions", get(pull_vault_sessions))
        .route("/catchup/vault/{vault_id}", get(catchup_vault))
        .route(
            "/vault/{vault_id}/source/{source_id}",
            put(update_source_metadata),
        )
        .route(
            "/vault/{vault_id}/source/{source_id}",
            delete(delete_vault_source),
        )
        .route("/vault/{vault_id}/terms", get(get_org_terms))
        .route("/vault/{vault_id}/vocabulary", post(update_org_vocabulary))
        .route("/vault/{vault_id}/acronyms", post(update_org_acronyms))
        .route("/vault/{vault_id}/images/upload", post(upload_user_image))
        .route("/vault/{vault_id}/images/resolve", post(resolve_user_image))
        .route("/vault/{vault_id}/images/delete", post(delete_user_images))
        .route("/vault/{vault_id}/files/upload", post(upload_user_file))
        .route("/vault/{vault_id}/files/delete", post(delete_user_images))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            workspace_authorization_boundary,
        ));

    Router::new()
        .merge(workspace_routes)
        .route("/orgs", get(list_organizations))
        .route("/org/{org_id}/users", get(list_org_users))
        .route("/vault/by-slug/{slug}", get(resolve_vault_by_slug))
        .route(
            "/vault/by-slug/{slug}/join",
            post(crate::workspace_domain_join::join),
        )
        .route("/vaults", get(list_vaults))
        .route("/vaults/deleted", get(list_deleted_vaults))
        // Registration creates the workspace ACL itself, so it cannot require a
        // pre-existing workspace context. The handler owns this exceptional flow.
        .route("/vault/{vault_id}/register", post(register_vault))
        .route("/catchup/head", get(catchup_head))
        .route("/catchup/all", get(catchup_all))
        .route("/catchup/user", get(catchup_user))
        .route("/catchup/org/{org_id}", get(catchup_org))
        .route("/me", get(get_current_user))
        .route(
            "/profile",
            put(update_current_user_profile).post(update_current_user_profile),
        )
        .route("/user-data", get(pull_user_data))
        .route("/user-data", post(push_user_data))
        // Talk track HTTP push fallback (when WebSocket unavailable)
        .route("/talk-tracks/push", post(push_talk_track))
        // Full sync endpoint (gzip-compressed for large payloads)
        .route("/full", post(full_sync))
        .route("/fetch-page-title", get(fetch_page_title))
        .route("/crawl-url", post(crawl_url_docs))
        // Increase body limit to 50MB for large sync payloads (delta sync checks, chunk uploads)
        .layer(DefaultBodyLimit::max(50 * 1024 * 1024))
        .layer(tower_http::compression::CompressionLayer::new().gzip(true))
}

#[cfg(test)]
mod tests {
    use super::{
        detect_raster_image, safe_content_disposition_filename, safe_file_extension, safe_file_stem,
    };

    #[test]
    fn sanitizes_uploaded_file_names() {
        assert_eq!(safe_file_stem("Q3 plan (final).pdf"), "Q3-plan--final");
        assert_eq!(
            safe_file_extension("Q3 plan (final).PDF", "application/pdf"),
            "pdf"
        );
        assert_eq!(safe_file_extension("README", "image/png"), "png");
        assert_eq!(
            safe_content_disposition_filename("report\"; inline.html"),
            "report__ inline.html"
        );
    }

    #[test]
    fn detects_supported_raster_images_by_signature() {
        assert_eq!(
            detect_raster_image(b"\x89PNG\r\n\x1a\nrest"),
            Some(("image/png", "png"))
        );
        assert_eq!(
            detect_raster_image(b"\xff\xd8\xffrest"),
            Some(("image/jpeg", "jpg"))
        );
        assert_eq!(
            detect_raster_image(b"RIFF1234WEBPrest"),
            Some(("image/webp", "webp"))
        );
        assert_eq!(
            detect_raster_image(b"0000ftypavifrest"),
            Some(("image/avif", "avif"))
        );
    }

    #[test]
    fn rejects_active_or_unrecognized_image_content() {
        assert_eq!(detect_raster_image(b"<svg><script/></svg>"), None);
        assert_eq!(detect_raster_image(b"not-an-image"), None);
    }
}
