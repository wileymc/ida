use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use chrono::{Duration, SecondsFormat, Utc};
use ida_shared::calendar::{
    map_google_calendar_event, CalendarEvent, GoogleCalendarItem, GoogleCalendarResponse,
    MAX_CALENDAR_ATTENDEES,
};
use ida_shared::types::{CalendarDomainRules, DEFAULT_CALENDAR_IGNORED_DOMAINS};
use ida_sync::{
    AccountPersonData, AccountPersonMutation, MutationAction, PersonData, PersonMutation,
    SessionPersonData, SessionPersonMutation, SyncMessage,
};
use rand::Rng;
use scraper::{ElementRef, Html};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
};
use tokio::sync::{Mutex as TokioMutex, Semaphore};
use tracing::{info, warn};
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::auth::{AuthError, AuthState, AuthenticatedUser};
use crate::db::{CloudAccount, CloudSession};

pub(crate) mod agent_email;
mod archive;
mod attachments;
pub mod background_email;
mod email_markdown;
mod gmail_credentials;
pub mod gmail_push;
use archive::EmailPageCursor;

const PARTICIPANT_ONLY_CALENDAR_ATTENDEES: usize = 1;

/// Shared HTTP client for outbound Google API calls (connection pooling + keep-alive).
static GOOGLE_API_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .pool_max_idle_per_host(5)
        .build()
        .expect("Failed to build shared Google API HTTP client")
});

/// Limit concurrent calendar proxy requests to avoid exhausting the DB connection
/// pool and overwhelming the single-vCPU server.
static CALENDAR_PROXY_SEMAPHORE: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(4));
static GMAIL_PROXY_SEMAPHORE: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(4));
static CALENDAR_SYNC_LOCKS: LazyLock<TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>> =
    LazyLock::new(|| TokioMutex::new(HashMap::new()));
static CALENDAR_SYNC_RECENT_RESULTS: LazyLock<
    TokioMutex<HashMap<String, CalendarSyncRecentResult>>,
> = LazyLock::new(|| TokioMutex::new(HashMap::new()));
const CALENDAR_SYNC_SERVER_COOLDOWN_SECONDS: i64 = 45;

// ============================================================================
// Types
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub state: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct OAuthLoginQuery {
    #[serde(default)]
    pub return_to: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OAuthStatePayload {
    csrf: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    return_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app_origin: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AuthMeResponse {
    pub email: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub picture: Option<String>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct GoogleTokenResponse {
    access_token: String,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleRefreshTokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    refresh_token: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
struct CalendarUpcomingQuery {
    #[serde(default)]
    max_results: Option<usize>,
    #[serde(default)]
    lookback_hours: Option<i64>,
    #[serde(default)]
    future_days: Option<i64>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
struct GmailAccountEmailsQuery {
    #[serde(default, alias = "vaultId")]
    vault_id: String,
    #[serde(default, alias = "accountIdentifier")]
    account_identifier: String,
    #[serde(default, alias = "maxResults")]
    max_results: Option<usize>,
    #[serde(default, alias = "threadId")]
    thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
pub struct AccountEmailPreview {
    pub id: String,
    pub thread_id: String,
    pub direction: String,
    pub subject: String,
    pub from_name: Option<String>,
    pub from_email: String,
    pub to_emails: Vec<String>,
    pub sent_at: i64,
    pub body_preview: String,
    pub gmail_url: String,
    pub cc_emails: Vec<String>,
    pub body_text: Option<String>,
    #[serde(default)]
    pub body_markdown: Option<String>,
    pub original_text: Option<String>,
    pub attachments: Vec<String>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub attachment_import_error: Option<String>,
    #[serde(skip)]
    #[schema(ignore)]
    pending_attachments: Vec<attachments::EmailAttachment>,
    pub inline_images: Vec<AccountEmailInlineImage>,
}

impl AccountEmailPreview {
    pub(crate) fn is_google_calendar_notification(&self) -> bool {
        [
            self.body_text.as_deref().unwrap_or(&self.body_preview),
            self.body_markdown.as_deref().unwrap_or_default(),
        ]
        .into_iter()
        .any(is_google_calendar_notification)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
pub struct AccountEmailInlineImage {
    pub attachment_id: String,
    pub content_id: String,
    pub file_name: String,
    pub content_type: String,
    pub alt_text: String,
}

#[derive(Debug, Deserialize)]
struct GmailMessageListResponse {
    #[serde(default)]
    messages: Vec<GmailMessageReference>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
struct GmailAccountEmailPageQuery {
    vault_id: String,
    account_identifier: String,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
struct GmailAccountEmailImageQuery {
    vault_id: String,
    account_identifier: String,
    thread_id: String,
    message_id: String,
    attachment_id: String,
    #[serde(default)]
    content_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailThreadListResponse {
    #[serde(default)]
    threads: Vec<GmailMessageReference>,
    #[serde(default)]
    next_page_token: Option<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
struct AccountEmailPage {
    messages: Vec<AccountEmailPreview>,
    next_page_token: Option<String>,
    failed_thread_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GmailMessageReference {
    id: String,
}

#[derive(Debug, Deserialize)]
struct GmailThread {
    #[serde(default)]
    messages: Vec<GmailMessage>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailMessage {
    id: String,
    #[serde(default)]
    thread_id: String,
    #[serde(default)]
    internal_date: String,
    #[serde(default)]
    snippet: String,
    #[serde(default)]
    payload: GmailMessagePart,
    #[serde(default)]
    label_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailMessagePart {
    #[serde(default)]
    filename: String,
    #[serde(default)]
    mime_type: String,
    #[serde(default)]
    headers: Vec<GmailHeader>,
    #[serde(default)]
    body: GmailMessageBody,
    #[serde(default)]
    parts: Vec<GmailMessagePart>,
}

#[derive(Debug, Clone, Deserialize)]
struct GmailHeader {
    name: String,
    value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct GmailMessageBody {
    #[serde(default)]
    size: usize,
    #[serde(default)]
    data: String,
    #[serde(default, rename = "attachmentId")]
    attachment_id: String,
}

#[derive(Debug, Deserialize)]
struct GmailAttachmentBody {
    #[serde(default)]
    data: String,
}

#[derive(Debug, Serialize)]
struct AccountEmailInlineImageData {
    file_name: String,
    content_type: String,
    data_base64: String,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
struct CalendarSyncRequest {
    #[serde(default, alias = "vaultId")]
    vault_id: Option<String>,
    #[serde(default, alias = "calendarMetricsConfig")]
    calendar_metrics_config: Option<CalendarMetricsConfigInput>,
    #[serde(default, alias = "forceRefresh", alias = "force")]
    force_refresh: bool,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
struct CalendarRefreshLinkedRequest {
    #[serde(default, alias = "sessionId")]
    session_id: String,
    #[serde(default, alias = "eventId")]
    event_id: String,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
struct CalendarServerSyncResponse {
    changed_session_count: i32,
    fetched_event_count: usize,
    materialized_session_count: usize,
}

#[derive(Debug, Clone)]
struct CalendarSyncRecentResult {
    finished_at: i64,
    response: CalendarServerSyncResponse,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
struct CalendarEventRefreshResult {
    status: String,
    event: Option<CalendarEvent>,
}

#[derive(Debug, Serialize)]
struct CalendarWatchResponse {
    expiration_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct GoogleCalendarWatchResponse {
    #[serde(default)]
    id: Option<String>,
    #[serde(default, rename = "resourceId")]
    resource_id: Option<String>,
    #[serde(default)]
    expiration: Option<String>,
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

#[derive(Debug)]
enum PendingCalendarPeopleMutation {
    Person {
        id: String,
        vault_id: String,
        canonical_email: String,
        name: Option<String>,
        title: Option<String>,
        is_internal: bool,
        internal_user_email: Option<String>,
        created_at: i64,
        updated_at: i64,
    },
    AccountPerson {
        id: String,
        vault_id: String,
        account_id: String,
        person_id: String,
        override_role: Option<String>,
        created_at: i64,
        updated_at: i64,
    },
    SessionPerson {
        id: String,
        vault_id: String,
        session_id: String,
        person_id: String,
        response_status: Option<String>,
        is_self: bool,
        attendees_omitted: bool,
        source_event_id: Option<String>,
        created_at: i64,
        updated_at: i64,
    },
}

impl PendingCalendarPeopleMutation {
    fn vault_id(&self) -> &str {
        match self {
            PendingCalendarPeopleMutation::Person { vault_id, .. }
            | PendingCalendarPeopleMutation::AccountPerson { vault_id, .. }
            | PendingCalendarPeopleMutation::SessionPerson { vault_id, .. } => vault_id,
        }
    }

    fn into_sync_message(self, server_seq: i64, server_ts: i64) -> SyncMessage {
        match self {
            PendingCalendarPeopleMutation::Person {
                id,
                vault_id,
                canonical_email,
                name,
                title,
                is_internal,
                internal_user_email,
                created_at,
                updated_at,
            } => SyncMessage::Person(PersonMutation {
                action: MutationAction::Update,
                id,
                data: Some(PersonData {
                    person_identity: None,
                    vault_id,
                    canonical_email,
                    name,
                    title,
                    is_internal,
                    internal_user_email,
                    created_at,
                    updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            }),
            PendingCalendarPeopleMutation::AccountPerson {
                id,
                vault_id,
                account_id,
                person_id,
                override_role,
                created_at,
                updated_at,
            } => SyncMessage::AccountPerson(AccountPersonMutation {
                action: MutationAction::Update,
                id,
                data: Some(AccountPersonData {
                    vault_id,
                    account_id,
                    person_id,
                    override_role,
                    created_at,
                    updated_at,
                }),
                mutation_id: None,
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            }),
            PendingCalendarPeopleMutation::SessionPerson {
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
            } => SyncMessage::SessionPerson(SessionPersonMutation {
                action: MutationAction::Update,
                id,
                data: Some(SessionPersonData {
                    vault_id,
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
                device_id: None,
                client_ts: None,
                origin_connection_id: None,
                server_seq: Some(server_seq),
                server_ts: Some(server_ts),
            }),
        }
    }
}

#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
struct CalendarMetricsConfigInput {
    #[serde(
        default = "calendar_metrics_default_true",
        alias = "includeInternalMeetings"
    )]
    include_internal_meetings: bool,
    #[serde(
        default = "calendar_metrics_default_true",
        alias = "includePartnerMeetings"
    )]
    include_partner_meetings: bool,
    #[serde(
        default = "calendar_metrics_default_true",
        alias = "includeExternalMeetings"
    )]
    include_external_meetings: bool,
    #[serde(default, alias = "includeUnacceptedInternalMeetings")]
    include_unaccepted_internal_meetings: bool,
    #[serde(default, alias = "includeUnacceptedPartnerMeetings")]
    include_unaccepted_partner_meetings: bool,
    #[serde(default, alias = "includeUnacceptedExternalMeetings")]
    include_unaccepted_external_meetings: bool,
    #[serde(default, alias = "internalDomains")]
    internal_domains: Vec<String>,
    #[serde(default, alias = "partnerDomains")]
    partner_domains: Vec<String>,
    #[serde(default, alias = "ignoredDomains")]
    ignored_domains: Vec<String>,
}

fn calendar_metrics_default_true() -> bool {
    true
}

impl Default for CalendarMetricsConfigInput {
    fn default() -> Self {
        Self {
            include_internal_meetings: false,
            include_partner_meetings: true,
            include_external_meetings: true,
            include_unaccepted_internal_meetings: false,
            include_unaccepted_partner_meetings: true,
            include_unaccepted_external_meetings: true,
            internal_domains: Vec::new(),
            partner_domains: Vec::new(),
            ignored_domains: Vec::new(),
        }
    }
}

const CALENDAR_READ_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events.readonly";
const GMAIL_READ_SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";

// ============================================================================
// Helpers
// ============================================================================

fn oauth_client_id() -> Result<String, AuthError> {
    std::env::var("OAUTH2_CLIENT_ID").map_err(|_| AuthError {
        error: "server_config".to_string(),
        message: "OAuth client ID not configured".to_string(),
    })
}

fn oauth_client_secret() -> Result<String, AuthError> {
    std::env::var("OAUTH2_CLIENT_SECRET").map_err(|_| AuthError {
        error: "server_config".to_string(),
        message: "OAuth client secret not configured".to_string(),
    })
}

fn oauth_redirect_uri() -> String {
    std::env::var("OAUTH2_REDIRECT_URI").unwrap_or_else(|_| {
        let base =
            std::env::var("PUBLIC_URL").unwrap_or_else(|_| "http://localhost:3000".to_string());
        format!("{}/api/auth/callback", base.trim_end_matches('/'))
    })
}

fn sanitize_return_to(return_to: Option<&str>) -> Option<String> {
    let value = return_to?.trim();
    if value.is_empty() {
        return None;
    }

    // Allow only site-local paths to avoid open redirects.
    if !value.starts_with('/') || value.starts_with("//") {
        return None;
    }

    if value.contains('\r') || value.contains('\n') {
        return None;
    }

    Some(value.to_string())
}

fn sanitize_oauth_prompt(prompt: Option<&str>) -> &'static str {
    match prompt.map(str::trim) {
        Some("consent select_account") => "consent select_account",
        Some("select_account") => "select_account",
        Some("consent") => "consent",
        _ => "consent",
    }
}

fn sanitize_app_origin(origin: Option<&str>) -> Option<String> {
    let raw = origin?.trim();
    if raw.is_empty() {
        return None;
    }

    let parsed = url::Url::parse(raw).ok()?;
    if parsed.scheme() != "http" {
        return None;
    }

    let Some(host) = parsed.host_str() else {
        return None;
    };
    if host != "localhost" && host != "127.0.0.1" && host != "::1" {
        return None;
    }

    let mut normalized = format!("{}://{}", parsed.scheme(), host);
    if let Some(port) = parsed.port() {
        normalized.push(':');
        normalized.push_str(&port.to_string());
    }
    Some(normalized)
}

fn extract_localhost_origin(headers: &HeaderMap) -> Option<String> {
    let origin_header = headers.get("Origin").and_then(|value| value.to_str().ok());
    if let Some(origin) = sanitize_app_origin(origin_header) {
        return Some(origin);
    }

    let referer_header = headers
        .get("Referer")
        .and_then(|value| value.to_str().ok())?;
    let parsed = url::Url::parse(referer_header).ok()?;
    let host = parsed.host_str()?;
    let mut origin = format!("{}://{}", parsed.scheme(), host);
    if let Some(port) = parsed.port() {
        origin.push(':');
        origin.push_str(&port.to_string());
    }
    sanitize_app_origin(Some(origin.as_str()))
}

fn is_google_token_invalid(status: reqwest::StatusCode, body: &str) -> bool {
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return true;
    }

    let lowered = body.to_ascii_lowercase();
    lowered.contains("invalid_token")
        || lowered.contains("invalid credentials")
        || lowered.contains("invalid_grant")
}

async fn get_web_session_oauth_from_headers(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
) -> Result<(String, String, Option<String>), AuthError> {
    let cookie_header = headers
        .get("Cookie")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AuthError {
            error: "missing_auth".to_string(),
            message: "Session cookie is required".to_string(),
        })?;

    let session_token =
        extract_session_token_from_cookies(cookie_header).ok_or_else(|| AuthError {
            error: "missing_auth".to_string(),
            message: "Session token not found".to_string(),
        })?;

    let oauth_tokens = state
        .db
        .get_web_session_oauth(&session_token)
        .await
        .map_err(|error| AuthError {
            error: "db_error".to_string(),
            message: format!("Failed to read web session OAuth tokens: {}", error),
        })?;

    let Some((access_token, refresh_token, _access_token_expires_at)) = oauth_tokens else {
        return Err(AuthError {
            error: "missing_auth".to_string(),
            message: "Calendar access is unavailable for this session. Please sign in again."
                .to_string(),
        });
    };

    Ok((session_token, access_token, refresh_token))
}

async fn refresh_web_session_access_token(
    state: &Arc<AuthState>,
    session_token: &str,
    refresh_token: &str,
) -> Result<(String, Option<String>), AuthError> {
    let (access_token, next_refresh_token, expires_at) =
        exchange_google_refresh_token(refresh_token).await?;

    state
        .db
        .update_web_session_oauth(
            session_token,
            &access_token,
            next_refresh_token.as_deref(),
            expires_at,
        )
        .await
        .map_err(|error| AuthError {
            error: "db_error".to_string(),
            message: format!("Failed to persist refreshed OAuth token: {}", error),
        })?;

    Ok((access_token, next_refresh_token))
}

async fn exchange_google_refresh_token(
    refresh_token: &str,
) -> Result<(String, Option<String>, Option<i64>), AuthError> {
    let client_id = oauth_client_id()?;
    let client_secret = oauth_client_secret()?;

    let refresh_response = GOOGLE_API_CLIENT
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ])
        .send()
        .await
        .map_err(|error| AuthError {
            error: "token_validation_failed".to_string(),
            message: format!("Failed to refresh OAuth token: {}", error),
        })?;

    if !refresh_response.status().is_success() {
        let body = refresh_response.text().await.unwrap_or_default();
        return Err(AuthError {
            error: "invalid_token".to_string(),
            message: format!("Failed to refresh OAuth token: {}", body),
        });
    }

    let payload = refresh_response
        .json::<GoogleRefreshTokenResponse>()
        .await
        .map_err(|error| AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse OAuth refresh response: {}", error),
        })?;

    let expires_at = payload
        .expires_in
        .map(|seconds| Utc::now().timestamp() + seconds.max(0));

    Ok((payload.access_token, payload.refresh_token, expires_at))
}

#[derive(Debug, Clone)]
struct CalendarCredentials {
    session_token: Option<String>,
    access_token: String,
    refresh_token: Option<String>,
}

async fn get_calendar_credentials_from_headers(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
) -> Result<CalendarCredentials, AuthError> {
    if let Some(access_token) = headers
        .get("Authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
    {
        return Ok(CalendarCredentials {
            session_token: None,
            access_token,
            refresh_token: None,
        });
    }

    let (session_token, access_token, refresh_token) =
        get_web_session_oauth_from_headers(state, headers).await?;

    Ok(CalendarCredentials {
        session_token: Some(session_token),
        access_token,
        refresh_token,
    })
}

async fn authenticated_user_for_calendar_owner(
    state: &Arc<AuthState>,
    owner_email: &str,
) -> Result<AuthenticatedUser, AuthError> {
    let user = state
        .db
        .get_user_by_email(owner_email)
        .await
        .map_err(db_error)?
        .ok_or_else(|| AuthError {
            error: "missing_auth".to_string(),
            message: format!("No Ida user found for calendar owner {}", owner_email),
        })?;

    let org_ids = state
        .db
        .get_user_organizations(&user.email)
        .await
        .map_err(db_error)?;
    let mut writable_orgs = Vec::new();
    for org_id in &org_ids {
        if state
            .db
            .has_write_permission(&user.email, org_id)
            .await
            .unwrap_or(false)
        {
            writable_orgs.push(org_id.clone());
        }
    }

    Ok(AuthenticatedUser {
        email: user.email,
        name: user.name,
        username: user.username,
        role: user.role,
        picture: user.picture,
        org_ids,
        writable_orgs,
    })
}

async fn process_claimed_calendar_sync_job(
    state: Arc<AuthState>,
    job: crate::db::CalendarSyncJob,
) -> Result<CalendarServerSyncResponse, AuthError> {
    if job.provider != "google" {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: format!("Unsupported calendar provider {}", job.provider),
        });
    }

    let user = authenticated_user_for_calendar_owner(&state, &job.owner_email).await?;
    let session_token = state
        .db
        .get_latest_calendar_web_session_token_for_email(&job.owner_email)
        .await
        .map_err(db_error)?
        .ok_or_else(|| AuthError {
            error: "missing_auth".to_string(),
            message: format!(
                "No valid browser OAuth session available for calendar owner {}",
                job.owner_email
            ),
        })?;

    let mut headers = HeaderMap::new();
    let cookie_value =
        HeaderValue::from_str(&format!("ida_session={}", session_token)).map_err(|error| {
            AuthError {
                error: "invalid_request".to_string(),
                message: format!("Failed to build calendar sync session cookie: {}", error),
            }
        })?;
    headers.insert(header::COOKIE, cookie_value);

    run_server_calendar_sync(
        state,
        user,
        headers,
        CalendarSyncRequest {
            vault_id: job.vault_id.clone(),
            calendar_metrics_config: None,
            force_refresh: true,
        },
    )
    .await
}

pub async fn process_calendar_sync_job(
    state: Arc<AuthState>,
    job_id: uuid::Uuid,
) -> Result<(), AuthError> {
    let now = Utc::now().timestamp();
    let Some(job) = state
        .db
        .claim_calendar_sync_job(job_id, now)
        .await
        .map_err(db_error)?
    else {
        return Ok(());
    };

    info!(
        job_id = %job.id,
        owner_email = %job.owner_email,
        provider = %job.provider,
        calendar_id = %job.calendar_id,
        reason = %job.reason,
        attempts = job.attempts,
        "Claimed calendar sync job"
    );

    let result = process_claimed_calendar_sync_job(state.clone(), job.clone()).await;
    let finished_at = Utc::now().timestamp();
    match result {
        Ok(response) => {
            let should_rerun = state
                .db
                .finish_calendar_sync_job(job.id, true, None, finished_at)
                .await
                .map_err(db_error)?;
            if should_rerun {
                spawn_calendar_sync_job_processor(state.clone(), job.id);
            } else {
                state
                    .db
                    .finish_calendar_sync_state(
                        &job.owner_email,
                        &job.provider,
                        &job.calendar_id,
                        true,
                        None,
                        finished_at,
                    )
                    .await
                    .map_err(db_error)?;
            }
            info!(
                job_id = %job.id,
                owner_email = %job.owner_email,
                should_rerun,
                changed_session_count = response.changed_session_count,
                fetched_event_count = response.fetched_event_count,
                materialized_session_count = response.materialized_session_count,
                "Finished calendar sync job"
            );
            Ok(())
        }
        Err(error) => {
            let message = format!("{}: {}", error.error, error.message);
            state
                .db
                .finish_calendar_sync_job(job.id, false, Some(&message), finished_at)
                .await
                .map_err(db_error)?;
            state
                .db
                .finish_calendar_sync_state(
                    &job.owner_email,
                    &job.provider,
                    &job.calendar_id,
                    false,
                    Some(&message),
                    finished_at,
                )
                .await
                .map_err(db_error)?;
            Err(error)
        }
    }
}

pub fn spawn_calendar_sync_job_processor(state: Arc<AuthState>, job_id: uuid::Uuid) {
    tokio::spawn(async move {
        if let Err(error) = process_calendar_sync_job(state, job_id).await {
            warn!(
                job_id = %job_id,
                error = %error.error,
                message = %error.message,
                "Calendar sync job failed"
            );
        }
    });
}

async fn request_google_calendar_json(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    url: reqwest::Url,
    allow_not_found: bool,
) -> Result<Option<String>, AuthError> {
    let _permit = CALENDAR_PROXY_SEMAPHORE
        .acquire()
        .await
        .map_err(|_| AuthError {
            error: "server_error".to_string(),
            message: "Calendar proxy semaphore closed".to_string(),
        })?;
    let mut credentials = get_calendar_credentials_from_headers(state, headers).await?;
    let client = &*GOOGLE_API_CLIENT;
    let mut attempted_refresh = false;

    loop {
        let response = client
            .get(url.clone())
            .bearer_auth(&credentials.access_token)
            .send()
            .await
            .map_err(|error| AuthError {
                error: "token_validation_failed".to_string(),
                message: format!("Calendar API request failed: {}", error),
            })?;

        let status = response.status();

        if status.is_success() {
            let body = response.text().await.map_err(|error| AuthError {
                error: "token_validation_failed".to_string(),
                message: format!("Failed to read Calendar API response: {}", error),
            })?;
            return Ok(Some(body));
        }

        if status == reqwest::StatusCode::NOT_FOUND && allow_not_found {
            return Ok(None);
        }

        let body = response.text().await.unwrap_or_default();
        if !attempted_refresh && is_google_token_invalid(status, &body) {
            if let (Some(session_token), Some(refresh_token_value)) = (
                credentials.session_token.clone(),
                credentials.refresh_token.clone(),
            ) {
                let (next_access_token, next_refresh_token) =
                    refresh_web_session_access_token(state, &session_token, &refresh_token_value)
                        .await?;
                credentials.access_token = next_access_token;
                credentials.refresh_token = next_refresh_token.or(Some(refresh_token_value));
                attempted_refresh = true;
                continue;
            }
        }

        if status == reqwest::StatusCode::FORBIDDEN {
            return Err(AuthError {
                error: "forbidden".to_string(),
                message: format!(
                    "Calendar API access denied. Ensure {} is granted and sign in again. Details: {}",
                    CALENDAR_READ_SCOPE, body
                ),
            });
        }

        let error_kind = if status == reqwest::StatusCode::UNAUTHORIZED {
            "missing_auth"
        } else {
            "calendar_api_error"
        };

        return Err(AuthError {
            error: error_kind.to_string(),
            message: format!("Calendar API request failed ({}): {}", status, body),
        });
    }
}

// A task-scoped test transport lets integration tests exercise the real worker
// without allowing production configuration to redirect Google credentials.
#[cfg(test)]
tokio::task_local! { static GMAIL_TEST_ORIGIN: String; }

#[cfg(test)]
fn gmail_test_url(url: reqwest::Url) -> reqwest::Url {
    GMAIL_TEST_ORIGIN
        .try_with(|origin| {
            let mut target = reqwest::Url::parse(origin).unwrap();
            target.set_path(url.path());
            target.set_query(url.query());
            target
        })
        .unwrap_or(url)
}

fn gmail_quota_error(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error")?.get("errors")?.as_array().cloned())
        .is_some_and(|errors| {
            errors.iter().any(|e| {
                matches!(
                    e.get("reason").and_then(|v| v.as_str()),
                    Some(
                        "rateLimitExceeded"
                            | "userRateLimitExceeded"
                            | "dailyLimitExceeded"
                            | "quotaExceeded"
                    )
                )
            })
        })
}

async fn request_google_gmail_json(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    url: reqwest::Url,
) -> Result<String, AuthError> {
    #[cfg(test)]
    let url = gmail_test_url(url);
    let _permit = GMAIL_PROXY_SEMAPHORE
        .acquire()
        .await
        .map_err(|_| AuthError {
            error: "server_error".to_string(),
            message: "Gmail proxy semaphore closed".to_string(),
        })?;
    let mut credentials = get_calendar_credentials_from_headers(state, headers).await?;
    let mut attempted_refresh = false;

    loop {
        let response = GOOGLE_API_CLIENT
            .get(url.clone())
            .bearer_auth(&credentials.access_token)
            .send()
            .await
            .map_err(|error| AuthError {
                error: "gmail_api_error".to_string(),
                message: format!("Gmail API request failed: {}", error),
            })?;
        let status = response.status();
        let body = response.text().await.map_err(|error| {
            warn!(%status, error = %error, "Failed to read Gmail API response body");
            AuthError {
                error: "gmail_api_error".to_string(),
                message: format!("Failed to read Gmail API response ({}): {}", status, error),
            }
        })?;

        if status.is_success() {
            if body.trim().is_empty() {
                warn!(%status, "Gmail API returned an empty response body");
                return Err(AuthError {
                    error: "gmail_api_error".to_string(),
                    message: format!(
                        "Gmail API returned an empty response ({}). Please retry.",
                        status
                    ),
                });
            }
            return Ok(body);
        }

        if !attempted_refresh && is_google_token_invalid(status, &body) {
            if let (Some(session_token), Some(refresh_token_value)) = (
                credentials.session_token.clone(),
                credentials.refresh_token.clone(),
            ) {
                let (next_access_token, next_refresh_token) =
                    refresh_web_session_access_token(state, &session_token, &refresh_token_value)
                        .await?;
                credentials.access_token = next_access_token;
                credentials.refresh_token = next_refresh_token.or(Some(refresh_token_value));
                attempted_refresh = true;
                continue;
            }
        }

        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || (status == reqwest::StatusCode::FORBIDDEN && gmail_quota_error(&body))
        {
            return Err(AuthError {
                error: "gmail_rate_limited".into(),
                message: "Gmail is temporarily rate limited. Capture will retry.".into(),
            });
        }
        if status == reqwest::StatusCode::FORBIDDEN {
            return Err(AuthError {
                error: "forbidden".to_string(),
                message: format!(
                    "Gmail read access is not connected. Reconnect Google and grant {}.",
                    GMAIL_READ_SCOPE
                ),
            });
        }

        let error_kind = if status == reqwest::StatusCode::NOT_FOUND {
            "gmail_not_found"
        } else if status == reqwest::StatusCode::BAD_REQUEST {
            "gmail_invalid_request"
        } else if status == reqwest::StatusCode::UNAUTHORIZED {
            "missing_auth"
        } else {
            "gmail_api_error"
        };
        Err(AuthError {
            error: error_kind.to_string(),
            message: format!("Gmail API request failed ({}): {}", status, body),
        })?
    }
}

fn normalize_account_domains(raw: Option<&str>) -> Vec<String> {
    let mut domains = Vec::new();
    for value in raw.unwrap_or_default().split([',', ';', '\n']) {
        let mut normalized = value.trim().to_ascii_lowercase();
        normalized = normalized
            .strip_prefix("https://")
            .or_else(|| normalized.strip_prefix("http://"))
            .unwrap_or(&normalized)
            .to_string();
        normalized = normalized
            .strip_prefix("www.")
            .unwrap_or(&normalized)
            .to_string();
        normalized = normalized
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default()
            .trim_end_matches('.')
            .to_string();
        if let Some((host, port)) = normalized.rsplit_once(':') {
            if port.chars().all(|ch| ch.is_ascii_digit()) {
                normalized = host.to_string();
            }
        }

        let is_valid = normalized.contains('.')
            && !normalized.starts_with('.')
            && !normalized.ends_with('.')
            && normalized
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '-');
        if is_valid && !domains.contains(&normalized) {
            domains.push(normalized);
        }
    }
    domains
}

fn extract_email_addresses(value: &str) -> Vec<String> {
    let mut addresses = Vec::new();
    for token in value.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                ',' | ';' | '<' | '>' | '(' | ')' | '"' | '\'' | '[' | ']'
            )
    }) {
        let candidate = token
            .trim_matches(|ch: char| {
                matches!(
                    ch,
                    ':' | '.' | ',' | ';' | '<' | '>' | '(' | ')' | '"' | '\''
                )
            })
            .to_ascii_lowercase();
        let Some((local, domain)) = candidate.rsplit_once('@') else {
            continue;
        };
        if local.is_empty()
            || !domain.contains('.')
            || !domain
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '-')
        {
            continue;
        }
        if !addresses.contains(&candidate) {
            addresses.push(candidate);
        }
    }
    addresses
}

fn address_matches_account_domain(address: &str, domains: &[String]) -> bool {
    let Some((_, address_domain)) = address.rsplit_once('@') else {
        return false;
    };
    let address_domain = address_domain.trim_end_matches('.').to_ascii_lowercase();
    domains.iter().any(|domain| {
        address_domain == *domain || address_domain.ends_with(&format!(".{}", domain))
    })
}

// Matchers are normalized account domains or exact linked-person email addresses.
// Keep addresses intact: a linked consultant must not include their whole domain.
fn address_matches_account_email(address: &str, matchers: &[String]) -> bool {
    matchers.iter().any(|matcher| {
        if matcher.contains('@') {
            address.eq_ignore_ascii_case(matcher)
        } else {
            address_matches_account_domain(address, std::slice::from_ref(matcher))
        }
    })
}

async fn account_email_matchers(
    state: &Arc<AuthState>,
    vault_id: &str,
    account_id: &str,
    domain: Option<&str>,
    mailbox: &str,
) -> Result<Vec<String>, AuthError> {
    let (owner, rules, mut internal_domains, emails): (
        String,
        Option<String>,
        Vec<String>,
        Vec<String>,
    ) = sqlx::query_as(
        "SELECT v.owner_email, v.calendar_domain_rules,
                    ARRAY(SELECT lower(trim(od.domain)) FROM organization_domains od
                          WHERE od.org_id = v.org_id),
                    ARRAY(
                        SELECT p.canonical_email FROM vault_account_people ap
                        JOIN vault_people p ON p.vault_id=ap.vault_id AND p.id=ap.person_id
                        WHERE ap.vault_id=v.vault_id AND ap.account_id=$2
                          AND NOT ap.deleted AND NOT p.deleted AND NOT p.is_internal
                          AND p.internal_user_email IS NULL
                          AND NOT EXISTS (
                              SELECT 1 FROM vault_members vm WHERE vm.vault_id=ap.vault_id
                                AND (vm.can_read OR vm.can_write OR vm.can_admin)
                                AND lower(trim(vm.email))=lower(trim(p.canonical_email))
                          )
                    )
             FROM vaults v WHERE v.vault_id = $1",
    )
    .bind(vault_id)
    .bind(account_id)
    .fetch_one(state.db.get_pool())
    .await
    .map_err(db_error)?;
    if let Some(rules) =
        rules.and_then(|rules| serde_json::from_str::<CalendarDomainRules>(&rules).ok())
    {
        internal_domains.extend(
            rules
                .internal_domains
                .iter()
                .flat_map(|domain| normalize_account_domains(Some(domain))),
        );
    }
    // A work mailbox or workspace owner identifies the team even in a
    // workspace with no organization or configured internal domains.
    internal_domains.extend(
        [mailbox, &owner]
            .into_iter()
            .filter(|email| !crate::sync::is_personal_domain(email))
            .filter_map(email_domain_lower),
    );
    let mut matchers = normalize_account_domains(domain);
    for email in emails {
        matchers.extend(extract_email_addresses(&email).into_iter().filter(|email| {
            !email.eq_ignore_ascii_case(mailbox.trim())
                && !email.eq_ignore_ascii_case(owner.trim())
                && !address_matches_account_domain(email, &internal_domains)
        }));
    }
    matchers.sort();
    matchers.dedup();
    Ok(matchers)
}

fn header_value<'a>(headers: &'a [GmailHeader], name: &str) -> &'a str {
    headers
        .iter()
        .find(|header| header.name.eq_ignore_ascii_case(name))
        .map(|header| header.value.as_str())
        .unwrap_or_default()
}

fn sender_name(from_header: &str) -> Option<String> {
    let name = from_header
        .split('<')
        .next()
        .unwrap_or_default()
        .trim()
        .trim_matches(['"', '\'']);
    if name.is_empty() || name.contains('@') {
        None
    } else {
        Some(name.to_string())
    }
}

fn decode_gmail_body(data: &str) -> Option<String> {
    if data.trim().is_empty() {
        return None;
    }
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(data)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(data))
        .ok()?;
    String::from_utf8(decoded).ok()
}

fn collect_mime_bodies(part: &GmailMessagePart, plain: &mut Vec<String>, html: &mut Vec<String>) {
    // A text attachment is not the message body.
    if !part.filename.is_empty() {
        return;
    }
    if let Some(decoded) = decode_gmail_body(&part.body.data) {
        if part.mime_type.eq_ignore_ascii_case("text/plain") {
            plain.push(decoded);
        } else if part.mime_type.eq_ignore_ascii_case("text/html") {
            html.push(decoded);
        }
    }
    for child in &part.parts {
        collect_mime_bodies(child, plain, html);
    }
}

fn normalize_content_id(value: &str) -> String {
    value
        .trim()
        .trim_matches(['<', '>'])
        .trim()
        .to_ascii_lowercase()
}

fn is_hidden_email_element(element: ElementRef<'_>) -> bool {
    std::iter::once(element)
        .chain(element.ancestors().filter_map(ElementRef::wrap))
        .any(|element| {
            let name = element.value().name();
            if matches!(name, "script" | "style" | "blockquote") {
                return true;
            }
            let class = element
                .value()
                .attr("class")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let id = element
                .value()
                .attr("id")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let element_type = element
                .value()
                .attr("type")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let signature_data = ["data-smartmail", "data-signature", "data-spark-signature"]
                .into_iter()
                .filter_map(|attribute| element.value().attr(attribute))
                .any(|value| value.to_ascii_lowercase().contains("signature"));
            class.contains("gmail_quote")
                || class.contains("yahoo_quoted")
                || class.contains("protonmail_quote")
                || class.contains("signature")
                || class.contains("email-footer")
                || class.contains("unsubscribe")
                || id.contains("signature")
                || id.contains("divrplyfwdmsg")
                || signature_data
                || element_type == "cite"
        })
}

fn parse_email_image_dimension(value: &str) -> Option<f32> {
    let value = value.trim().trim_end_matches("px").trim();
    let dimension = value.parse::<f32>().ok()?;
    dimension.is_finite().then_some(dimension)
}

fn email_image_dimension(element: ElementRef<'_>, name: &str) -> Option<f32> {
    element
        .value()
        .attr(name)
        .and_then(parse_email_image_dimension)
        .or_else(|| {
            element.value().attr("style").and_then(|style| {
                style.split(';').find_map(|declaration| {
                    let (property, value) = declaration.split_once(':')?;
                    property
                        .trim()
                        .eq_ignore_ascii_case(name)
                        .then(|| parse_email_image_dimension(value))
                        .flatten()
                })
            })
        })
}

fn is_likely_signature_inline_image(element: ElementRef<'_>, content_id: &str) -> bool {
    let width = email_image_dimension(element, "width");
    let height = email_image_dimension(element, "height");
    if width.is_some_and(|value| value <= 2.0) || height.is_some_and(|value| value <= 2.0) {
        return true;
    }

    let compact = match (width, height) {
        (Some(width), Some(height)) => width <= 600.0 && height <= 120.0,
        (_, Some(height)) => height <= 96.0,
        (Some(width), None) => width <= 96.0,
        (None, None) => false,
    };
    if !compact {
        return false;
    }

    let mut hints = vec![content_id.to_ascii_lowercase()];
    for ancestor in element.ancestors().take(5) {
        let Some(ancestor) = ElementRef::wrap(ancestor) else {
            continue;
        };
        for attribute in ["alt", "title", "class", "id", "href"] {
            if let Some(value) = ancestor.value().attr(attribute) {
                hints.push(value.to_ascii_lowercase());
            }
        }
    }
    let hints = hints.join(" ");
    [
        "signature",
        "company-logo",
        "brand-logo",
        "linkedin",
        "facebook",
        "instagram",
        "twitter",
        "youtube",
        "tiktok",
        "social-icon",
    ]
    .iter()
    .any(|marker| hints.contains(marker))
        || hints
            .split(|character: char| !character.is_ascii_alphanumeric())
            .any(|word| word == "logo")
}

fn html_inline_image_references(html: &str) -> Vec<(String, String)> {
    let fragment = Html::parse_fragment(html);
    let mut references = Vec::new();
    for node in fragment.root_element().descendants() {
        let Some(element) = ElementRef::wrap(node) else {
            continue;
        };
        if element.value().name() != "img" || is_hidden_email_element(element) {
            continue;
        }
        let src = element.value().attr("src").unwrap_or_default().trim();
        let Some((scheme, content_id)) = src.split_once(':') else {
            continue;
        };
        if !scheme.eq_ignore_ascii_case("cid") {
            continue;
        }
        let content_id = normalize_content_id(content_id);
        if content_id.is_empty() || references.iter().any(|(id, _)| id == &content_id) {
            continue;
        }
        if is_likely_signature_inline_image(element, &content_id) {
            continue;
        }
        references.push((
            content_id,
            element
                .value()
                .attr("alt")
                .unwrap_or_default()
                .trim()
                .to_string(),
        ));
    }
    references
}

fn collect_image_parts<'a>(part: &'a GmailMessagePart, images: &mut Vec<&'a GmailMessagePart>) {
    if part.mime_type.to_ascii_lowercase().starts_with("image/") {
        images.push(part);
    }
    for child in &part.parts {
        collect_image_parts(child, images);
    }
}

fn is_supported_inline_image_type(content_type: &str) -> bool {
    matches!(
        content_type.trim().to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif"
    )
}

fn email_inline_images(message: &GmailMessage) -> Vec<AccountEmailInlineImage> {
    let mut plain = Vec::new();
    let mut html = Vec::new();
    collect_mime_bodies(&message.payload, &mut plain, &mut html);
    let references = html
        .iter()
        .flat_map(|body| html_inline_image_references(body))
        .collect::<Vec<_>>();
    if references.is_empty() {
        return Vec::new();
    }

    let mut parts = Vec::new();
    collect_image_parts(&message.payload, &mut parts);
    references
        .into_iter()
        .filter_map(|(content_id, alt_text)| {
            let part = parts.iter().find(|part| {
                normalize_content_id(header_value(&part.headers, "Content-ID")) == content_id
            })?;
            if part.body.attachment_id.is_empty() {
                return None;
            }
            if !is_supported_inline_image_type(&part.mime_type) {
                return None;
            }
            let file_name = if part.filename.trim().is_empty() {
                if alt_text.is_empty() {
                    "email-image".to_string()
                } else {
                    alt_text.clone()
                }
            } else {
                part.filename.trim().to_string()
            };
            Some(AccountEmailInlineImage {
                attachment_id: part.body.attachment_id.clone(),
                content_id,
                file_name,
                content_type: part.mime_type.to_ascii_lowercase(),
                alt_text,
            })
        })
        .take(6)
        .collect()
}

fn requested_inline_image(
    mut images: Vec<AccountEmailInlineImage>,
    attachment_id: &str,
    content_id: Option<&str>,
) -> Option<AccountEmailInlineImage> {
    if let Some(content_id) = content_id {
        return images
            .into_iter()
            .find(|image| image.content_id == content_id);
    }
    if let Some(index) = images
        .iter()
        .position(|image| image.attachment_id == attachment_id)
    {
        return Some(images.swap_remove(index));
    }
    // Compatibility for already-shipped clients that only send Gmail's
    // ephemeral attachment ID. Never guess when a message has multiple images.
    (images.len() == 1).then(|| images.remove(0))
}

fn html_text_without_quotes(html: &str) -> String {
    html_email_text(html, true)
}

fn html_email_text(html: &str, hide_quotes: bool) -> String {
    let fragment = Html::parse_fragment(html);
    let mut output = String::new();
    let mut previous_block = None;
    let mut previous_space = false;

    for node in fragment.root_element().descendants() {
        if ElementRef::wrap(node).is_some_and(|element| element.value().name() == "br") {
            output.push('\n');
        }
        let Some(text) = node.value().as_text() else {
            continue;
        };
        let excluded = node.ancestors().any(|ancestor| {
            let Some(element) = ElementRef::wrap(ancestor) else {
                return false;
            };
            let name = element.value().name();
            if matches!(name, "script" | "style") {
                return true;
            }
            if !hide_quotes {
                return false;
            }
            if name == "blockquote" {
                return true;
            }
            let class = element
                .value()
                .attr("class")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let id = element
                .value()
                .attr("id")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let element_type = element
                .value()
                .attr("type")
                .unwrap_or_default()
                .to_ascii_lowercase();
            class.contains("gmail_quote")
                || class.contains("yahoo_quoted")
                || class.contains("protonmail_quote")
                || class.contains("gmail_signature")
                || class.contains("email-signature")
                || class.contains("email_signature")
                || class.contains("email-footer")
                || class.contains("unsubscribe")
                || element.value().attr("data-smartmail") == Some("gmail_signature")
                || id.contains("divrplyfwdmsg")
                || element_type == "cite"
        });
        if !excluded {
            let value = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if !value.is_empty() {
                let block = node
                    .ancestors()
                    .find(|ancestor| {
                        ElementRef::wrap(*ancestor).is_some_and(|element| {
                            matches!(
                                element.value().name(),
                                "p" | "div"
                                    | "li"
                                    | "tr"
                                    | "td"
                                    | "section"
                                    | "pre"
                                    | "h1"
                                    | "h2"
                                    | "h3"
                            )
                        })
                    })
                    .map(|node| node.id());
                if !output.is_empty() && block != previous_block {
                    output.push_str("\n\n");
                } else if !output.is_empty()
                    && !output.ends_with(char::is_whitespace)
                    && (previous_space || text.starts_with(char::is_whitespace))
                {
                    output.push(' ');
                }
                output.push_str(&value);
                previous_space = text.ends_with(char::is_whitespace);
                previous_block = block;
                if let Some(anchor) = node
                    .ancestors()
                    .filter_map(ElementRef::wrap)
                    .find(|element| element.value().name() == "a")
                {
                    let href = anchor.value().attr("href").unwrap_or_default();
                    let last_text = anchor
                        .descendants()
                        .filter(|node| node.value().as_text().is_some())
                        .last()
                        .map(|node| node.id());
                    if last_text == Some(node.id())
                        && (href.starts_with("https://") || href.starts_with("http://"))
                        && !anchor.text().collect::<String>().contains(href)
                    {
                        output.push_str(&format!(" ({})", href));
                    }
                }
            }
        }
    }

    output.trim().to_string()
}

fn is_outlook_header_block(lines: &[&str], index: usize) -> bool {
    if !lines[index]
        .trim()
        .to_ascii_lowercase()
        .starts_with("from:")
    {
        return false;
    }
    let end = (index + 7).min(lines.len());
    let window = lines[index..end]
        .iter()
        .map(|line| line.trim().to_ascii_lowercase())
        .collect::<Vec<_>>();
    window
        .iter()
        .any(|line| line.starts_with("sent:") || line.starts_with("date:"))
        && window.iter().any(|line| line.starts_with("to:"))
        && window.iter().any(|line| line.starts_with("subject:"))
}

fn truncate_preview(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    let mut truncated = value.chars().take(max_chars).collect::<String>();
    truncated = truncated.trim_end().to_string();
    truncated.push('…');
    truncated
}

fn strip_threaded_content(value: &str) -> String {
    let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
    let lines = normalized.lines().collect::<Vec<_>>();
    let mut kept = Vec::new();
    let mut prior_blank = true;

    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let lowered = trimmed.to_ascii_lowercase();
        let is_reply_marker = (lowered.starts_with("on ") && lowered.ends_with(" wrote:"))
            || lowered == "-----original message-----"
            || lowered.contains("forwarded message")
            || lowered.starts_with("begin forwarded message:")
            || is_outlook_header_block(&lines, index);
        if is_reply_marker {
            break;
        }
        if trimmed.starts_with('>') {
            continue;
        }
        if trimmed.is_empty() {
            if !prior_blank && !kept.is_empty() {
                kept.push(String::new());
            }
            prior_blank = true;
        } else {
            kept.push(trimmed.to_string());
            prior_blank = false;
        }
    }

    while kept.last().is_some_and(String::is_empty) {
        kept.pop();
    }
    kept.join("\n")
}

fn message_body_preview(message: &GmailMessage) -> String {
    let mut plain = Vec::new();
    let mut html = Vec::new();
    collect_mime_bodies(&message.payload, &mut plain, &mut html);

    let preferred = plain
        .into_iter()
        .map(|value| strip_threaded_content(&value))
        .find(|value| !value.is_empty())
        .or_else(|| {
            html.into_iter()
                .map(|value| strip_threaded_content(&html_text_without_quotes(&value)))
                .find(|value| !value.is_empty())
        })
        .unwrap_or_else(|| strip_threaded_content(&message.snippet));
    truncate_preview(&preferred, 1200)
}

const CALENDAR_SCHEDULING_METHODS: [&str; 8] = [
    "REQUEST",
    "REPLY",
    "CANCEL",
    "ADD",
    "REFRESH",
    "COUNTER",
    "DECLINECOUNTER",
    "PUBLISH",
];

fn is_calendar_scheduling_method(method: &str) -> bool {
    let normalized = method.trim().trim_matches('"').to_ascii_uppercase();
    CALENDAR_SCHEDULING_METHODS.contains(&normalized.as_str())
}

fn calendar_method_from_content_type(content_type: &str) -> Option<&str> {
    content_type.split(';').skip(1).find_map(|parameter| {
        let (name, value) = parameter.split_once('=')?;
        name.trim()
            .eq_ignore_ascii_case("method")
            .then_some(value.trim())
    })
}

fn calendar_method_from_body(body: &str) -> Option<&str> {
    body.lines().find_map(|line| {
        let (name, value) = line.trim().split_once(':')?;
        name.eq_ignore_ascii_case("METHOD").then_some(value.trim())
    })
}

fn is_calendar_scheduling_part(part: &GmailMessagePart) -> bool {
    if part.mime_type.eq_ignore_ascii_case("text/calendar") {
        let header_method =
            calendar_method_from_content_type(header_value(&part.headers, "Content-Type"));
        let body_method = decode_gmail_body(&part.body.data)
            .as_deref()
            .and_then(calendar_method_from_body)
            .map(str::to_string);

        if header_method.is_some_and(is_calendar_scheduling_method)
            || body_method
                .as_deref()
                .is_some_and(is_calendar_scheduling_method)
        {
            return true;
        }
    }

    part.parts.iter().any(is_calendar_scheduling_part)
}

fn is_google_calendar_notification(body: &str) -> bool {
    let text = body
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let opening = text.trim_start_matches([' ', '|']);
    let opening = opening
        .strip_prefix("join with google meet")
        .map_or(opening, |rest| {
            let rest = rest.trim_start();
            let rest = if rest.starts_with("(https://meet.google.com/") {
                rest.split_once(')')
                    .map_or(rest, |(_, following)| following)
            } else {
                rest
            };
            rest.trim_start_matches([' ', '|', '-', '–', '—'])
        });
    let google_footer = text.contains("sent by google calendar")
        || text.contains("invitation from google calendar");
    let invitation = opening.starts_with("you have been invited to the following event")
        || opening
            .strip_prefix("you have been invited by ")
            .and_then(|intro| intro.split_once(" to "))
            .is_some_and(|(_, event)| event.starts_with("attend an event named "));
    if invitation {
        // Stored previews can end before the footer. Match the template's
        // section headings in plain text and in the old flattened tables.
        return google_footer || {
            let mut when = false;
            let mut guests = false;
            for line in body.split(['\n', '|']) {
                let heading = line.trim().trim_matches(['#', '*']).trim();
                when |= heading.eq_ignore_ascii_case("When")
                    || heading.eq_ignore_ascii_case("When CHANGED");
                guests |= heading.eq_ignore_ascii_case("Guests");
            }
            when && guests
        };
    }
    google_footer
        && [
            "this event has been updated",
            "this event has been canceled",
            "this event has been cancelled",
        ]
        .iter()
        .any(|prefix| opening.starts_with(prefix))
}

fn is_calendar_scheduling_message(message: &GmailMessage) -> bool {
    if is_calendar_scheduling_part(&message.payload) {
        return true;
    }
    let mut plain = Vec::new();
    let mut html = Vec::new();
    collect_mime_bodies(&message.payload, &mut plain, &mut html);
    plain
        .iter()
        .any(|body| is_google_calendar_notification(&strip_threaded_content(body)))
        || html.iter().any(|body| {
            let text = html_text_without_quotes(body);
            is_google_calendar_notification(&strip_threaded_content(&text))
        })
}

fn gmail_search_query(domains: &[String]) -> String {
    let domain_filters = domains
        .iter()
        .flat_map(|domain| {
            if domain.contains('@') {
                let address = domain.replace('\\', "\\\\").replace('"', "\\\"");
                return [
                    format!("from:(\"{}\")", address),
                    format!("to:(\"{}\")", address),
                    format!("cc:(\"{}\")", address),
                ];
            }
            [
                format!("from:(@{})", domain),
                format!("to:(@{})", domain),
                format!("cc:(@{})", domain),
            ]
        })
        .collect::<Vec<_>>();
    let account_filter = if domain_filters.len() == 1 {
        domain_filters[0].clone()
    } else {
        format!("{{{}}}", domain_filters.join(" "))
    };
    format!("{} -in:drafts", account_filter)
}

pub(crate) fn gmail_message_url(mailbox: &str, message_id: &str) -> String {
    let mut url = reqwest::Url::parse("https://mail.google.com/mail/").expect("static Gmail URL");
    url.query_pairs_mut()
        .append_pair("authuser", &mailbox.trim().to_ascii_lowercase());
    url.set_fragment(Some(&format!("all/{message_id}")));
    url.into()
}

fn is_visible_account_email(message: &GmailMessage, include_trash: bool) -> bool {
    !message.label_ids.iter().any(|label| {
        matches!(label.as_str(), "DRAFT" | "SPAM") || (!include_trash && label == "TRASH")
    }) && !is_calendar_scheduling_message(message)
}

fn message_matches_account(message: &GmailMessage, domains: &[String]) -> bool {
    ["From", "To", "Cc"].iter().any(|name| {
        extract_email_addresses(header_value(&message.payload.headers, name))
            .iter()
            .any(|address| address_matches_account_email(address, domains))
    })
}

fn email_attachment_names(part: &GmailMessagePart, names: &mut Vec<String>) {
    if !part.filename.is_empty() {
        names.push(part.filename.clone());
    }
    for child in &part.parts {
        email_attachment_names(child, names);
    }
}

fn account_email_message(
    message: &GmailMessage,
    mailbox: &str,
    domains: &[String],
    full: bool,
) -> AccountEmailPreview {
    let from_header = header_value(&message.payload.headers, "From");
    let from_email = extract_email_addresses(from_header)
        .first()
        .cloned()
        .unwrap_or_default();
    let mut attachments = Vec::new();
    email_attachment_names(&message.payload, &mut attachments);
    let inline_images = if full {
        email_inline_images(message)
    } else {
        Vec::new()
    };
    let body_markdown = if full {
        let mut plain = Vec::new();
        let mut html = Vec::new();
        collect_mime_bodies(&message.payload, &mut plain, &mut html);
        html.iter().find_map(|body| email_markdown::from_html(body))
    } else {
        None
    };
    let (body_text, original_text) = if full {
        let mut plain = Vec::new();
        let mut html = Vec::new();
        collect_mime_bodies(&message.payload, &mut plain, &mut html);
        let plain_body = plain.into_iter().find(|body| !body.trim().is_empty());
        let html_body = html.into_iter().find(|body| !body.trim().is_empty());
        // Gmail's plain-text alternative can flatten quoted history into the current
        // message and drops inline-image placement. When the HTML body references an
        // attached image, its quote containers are the authoritative message boundary.
        let prefer_html = !inline_images.is_empty();
        let preferred_html = if prefer_html {
            html_body.as_deref()
        } else {
            None
        };
        let (clean, original) = if let Some(body) = preferred_html {
            (
                strip_threaded_content(&html_text_without_quotes(body)),
                html_email_text(body, false),
            )
        } else if let Some(body) = plain_body {
            (strip_threaded_content(&body), body)
        } else if let Some(body) = html_body {
            (
                strip_threaded_content(&html_text_without_quotes(&body)),
                html_email_text(&body, false),
            )
        } else {
            // No inline body: retain the preview and do not claim it is complete.
            (String::new(), String::new())
        };
        if original.is_empty() {
            (None, None)
        } else {
            let clean = if clean.is_empty() {
                original.clone()
            } else {
                clean
            };
            let quoted = (clean.trim() != original.trim()).then_some(original);
            (Some(clean), quoted)
        }
    } else {
        (None, None)
    };
    AccountEmailPreview {
        id: message.id.clone(),
        thread_id: message.thread_id.clone(),
        direction: if address_matches_account_email(&from_email, domains) {
            "incoming"
        } else {
            "outgoing"
        }
        .to_string(),
        subject: {
            let subject = header_value(&message.payload.headers, "Subject").trim();
            if subject.is_empty() {
                "(No subject)"
            } else {
                subject
            }
            .to_string()
        },
        from_name: sender_name(from_header),
        from_email,
        to_emails: extract_email_addresses(header_value(&message.payload.headers, "To")),
        cc_emails: extract_email_addresses(header_value(&message.payload.headers, "Cc")),
        sent_at: message.internal_date.parse::<i64>().unwrap_or_default() / 1000,
        body_preview: message_body_preview(message),
        gmail_url: gmail_message_url(mailbox, &message.id),
        body_text,
        body_markdown,
        original_text,
        attachments,
        attachment_import_error: None,
        pending_attachments: attachments::collect(&message.payload),
        inline_images,
    }
}

fn account_thread_messages(
    messages: Vec<GmailMessage>,
    mailbox: &str,
    domains: &[String],
) -> Result<Vec<AccountEmailPreview>, AuthError> {
    account_thread_messages_with_trash(messages, mailbox, domains, false)
}

fn account_thread_messages_for_capture(
    messages: Vec<GmailMessage>,
    mailbox: &str,
    domains: &[String],
) -> Result<Vec<AccountEmailPreview>, AuthError> {
    account_thread_messages_with_trash(messages, mailbox, domains, true)
}

fn account_thread_messages_with_trash(
    messages: Vec<GmailMessage>,
    mailbox: &str,
    domains: &[String],
    include_trash: bool,
) -> Result<Vec<AccountEmailPreview>, AuthError> {
    // Verify the thread belongs to this account, then retain its whole conversation,
    // including internal follow-ups that no longer address the account directly.
    let visible = messages
        .into_iter()
        .filter(|message| is_visible_account_email(message, include_trash))
        .collect::<Vec<_>>();
    if !visible
        .iter()
        .any(|message| message_matches_account(message, domains))
    {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "No email for this account in this thread".to_string(),
        });
    }
    let mut result = visible
        .iter()
        .map(|message| account_email_message(message, mailbox, domains, true))
        .collect::<Vec<_>>();
    result.sort_by_key(|message| message.sent_at);
    Ok(result)
}

fn encode_oauth_state(csrf: &str, return_to: Option<&str>, app_origin: Option<&str>) -> String {
    let payload = OAuthStatePayload {
        csrf: csrf.to_string(),
        return_to: sanitize_return_to(return_to),
        app_origin: sanitize_app_origin(app_origin),
    };

    match serde_json::to_vec(&payload) {
        Ok(bytes) => {
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
        }
        Err(_) => csrf.to_string(),
    }
}

fn decode_oauth_state(state: Option<&str>) -> Option<OAuthStatePayload> {
    let raw = state?;
    let decoded =
        base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, raw).ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn resolve_post_auth_redirect(base_app_url: &str, state: Option<&str>) -> String {
    let payload = decode_oauth_state(state);
    let effective_base = payload
        .as_ref()
        .and_then(|value| sanitize_app_origin(value.app_origin.as_deref()))
        .unwrap_or_else(|| base_app_url.to_string());

    let return_to = payload
        .as_ref()
        .and_then(|value| sanitize_return_to(value.return_to.as_deref()));
    let Some(return_to) = return_to else {
        return effective_base;
    };

    // CLI approval must stay on the OAuth callback origin, where the new
    // HttpOnly session cookie is installed, even when WEBAPP_URL is elsewhere.
    if return_to.starts_with("/api/v1/auth/device/approve?user_code=") {
        return return_to;
    }

    if let Ok(base) = url::Url::parse(&effective_base) {
        if let Ok(joined) = base.join(&return_to) {
            return joined.to_string();
        }
    }

    return_to
}

fn normalize_cookie_host(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    if let Some(without_brackets) = trimmed
        .strip_prefix('[')
        .and_then(|value| value.split(']').next())
    {
        return without_brackets.to_ascii_lowercase();
    }

    trimmed
        .split(':')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase()
}

fn should_use_secure_cookie(headers: Option<&HeaderMap>) -> bool {
    if let Ok(raw) = std::env::var("COOKIE_SECURE") {
        let value = raw.trim().to_ascii_lowercase();
        return !(value == "0" || value == "false");
    }

    // Default to secure cookies except when request host is localhost in
    // plain-http dev. Prefer request headers over environment URLs because
    // local dev often reuses staging PUBLIC_URL values.
    if let Some(headers) = headers {
        let host_header = headers
            .get("x-forwarded-host")
            .or_else(|| headers.get("host"))
            .and_then(|value| value.to_str().ok())
            .map(normalize_cookie_host);

        if let Some(host) = host_header {
            if host == "localhost" || host == "127.0.0.1" || host == "::1" {
                return false;
            }
        }
    }

    true
}

fn generate_session_token() -> String {
    let mut rng = rand::thread_rng();
    let bytes: [u8; 32] = rng.gen();
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

fn session_cookie(token: &str, max_age_secs: i64, secure: bool) -> String {
    let mut cookie = format!(
        "ida_session={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        token, max_age_secs
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_session_cookie(secure: bool) -> String {
    let mut cookie = "ida_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0".to_string();
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn oauth_state_cookie(csrf: &str, secure: bool) -> String {
    let mut cookie = format!(
        "ida_oauth_state={}; Path=/api/auth/callback; HttpOnly; SameSite=Lax; Max-Age=600",
        csrf
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_oauth_state_cookie(secure: bool) -> String {
    let mut cookie =
        "ida_oauth_state=; Path=/api/auth/callback; HttpOnly; SameSite=Lax; Max-Age=0".to_string();
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn extract_named_cookie(cookie_header: &str, name: &str) -> Option<String> {
    let prefix = format!("{}=", name);
    cookie_header.split(';').find_map(|part| {
        let value = part.trim().strip_prefix(&prefix)?.trim();
        (!value.is_empty()).then(|| value.to_string())
    })
}

fn validate_oauth_state(headers: &HeaderMap, encoded_state: Option<&str>) -> Result<(), AuthError> {
    let expected = headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|cookies| extract_named_cookie(cookies, "ida_oauth_state"));
    let received = decode_oauth_state(encoded_state).map(|payload| payload.csrf);

    if expected.is_some() && expected == received {
        Ok(())
    } else {
        Err(AuthError {
            error: "invalid_oauth_state".to_string(),
            message: "OAuth state validation failed; please start sign-in again".to_string(),
        })
    }
}

/// Extract session token from Cookie header
pub fn extract_session_token_from_cookies(cookie_header: &str) -> Option<String> {
    extract_named_cookie(cookie_header, "ida_session")
}

// ============================================================================
// Handlers
// ============================================================================

/// GET /api/auth/login - Redirect to Google OAuth consent screen
async fn login(
    Query(query): Query<OAuthLoginQuery>,
    headers: HeaderMap,
) -> Result<Response, AuthError> {
    let client_id = oauth_client_id()?;
    let redirect_uri = oauth_redirect_uri();
    let prompt = sanitize_oauth_prompt(query.prompt.as_deref());
    let app_origin = extract_localhost_origin(&headers);

    let csrf = generate_session_token();
    let state = encode_oauth_state(&csrf, query.return_to.as_deref(), app_origin.as_deref());

    let oauth_scopes = format!(
        "openid email profile {} {}",
        CALENDAR_READ_SCOPE, GMAIL_READ_SCOPE
    );

    let params = form_urlencoded::Serializer::new(String::new())
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &oauth_scopes)
        .append_pair("access_type", "offline")
        .append_pair("prompt", prompt)
        .append_pair("state", &state)
        .finish();

    let auth_url = format!("https://accounts.google.com/o/oauth2/v2/auth?{}", params,);

    let secure = should_use_secure_cookie(Some(&headers));
    let cookie = oauth_state_cookie(&csrf, secure);
    let mut response = Redirect::temporary(&auth_url).into_response();
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| AuthError {
            error: "oauth_state_failed".to_string(),
            message: "Failed to initialize OAuth state".to_string(),
        })?,
    );
    Ok(response)
}

/// GET /api/auth/callback - Exchange code for token, create session
async fn callback(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    Query(query): Query<OAuthCallbackQuery>,
) -> Result<Response, AuthError> {
    validate_oauth_state(&headers, query.state.as_deref())?;

    if let Some(error) = query.error {
        warn!(error = %error, "OAuth callback received error");
        return Err(AuthError {
            error: "oauth_error".to_string(),
            message: format!("OAuth authorization failed: {}", error),
        });
    }

    let code = query.code.ok_or_else(|| AuthError {
        error: "missing_code".to_string(),
        message: "No authorization code received".to_string(),
    })?;

    let client_id = oauth_client_id()?;
    let client_secret = oauth_client_secret()?;
    let redirect_uri = oauth_redirect_uri();

    // Exchange authorization code for access token
    let token_response = GOOGLE_API_CLIENT
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("code", code.as_str()),
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await
        .map_err(|e| AuthError {
            error: "token_exchange_failed".to_string(),
            message: format!("Failed to exchange code for token: {}", e),
        })?;

    if !token_response.status().is_success() {
        let body = token_response.text().await.unwrap_or_default();
        warn!(body = %body, "Token exchange failed");
        return Err(AuthError {
            error: "token_exchange_failed".to_string(),
            message: "Failed to exchange authorization code for token".to_string(),
        });
    }

    let token_data: GoogleTokenResponse = token_response.json().await.map_err(|e| AuthError {
        error: "token_parse_failed".to_string(),
        message: format!("Failed to parse token response: {}", e),
    })?;

    // Validate the access token with Google to get user info
    let (email, name, picture) =
        crate::auth::validate_google_token(&token_data.access_token).await?;

    // Upsert user
    if let Err(e) = state
        .db
        .upsert_user_on_login(&email, &name, picture.as_deref(), "google")
        .await
    {
        warn!(error = %e, email = %email, "Failed to upsert user on OAuth login");
    }

    // Auto-provision by domain
    if let Err(e) = state.db.auto_provision_user_by_domain(&email).await {
        tracing::debug!(error = %e, email = %email, "No domain-based auto-provisioning");
    }

    // Create session in database
    let session_token = generate_session_token();
    let expires_at = chrono::Utc::now().timestamp() + 30 * 24 * 3600; // 30 days

    state
        .db
        .create_web_session(
            &session_token,
            &email,
            Some(&token_data.access_token),
            token_data.refresh_token.as_deref(),
            token_data
                .expires_in
                .map(|value| chrono::Utc::now().timestamp() + value.max(0)),
            expires_at,
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to create web session");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to create session".to_string(),
            }
        })?;

    info!(email = %email, "OAuth login successful, session created");

    if let Some(refresh) = token_data.refresh_token {
        let state = state.clone();
        let email = email.clone();
        tokio::spawn(async move {
            if let Err(error) = background_email::enroll_web(&state, &email, &refresh).await {
                warn!(kind = %error.error, "Background Gmail authorization needs reconnection");
            }
        });
    }

    // Redirect to webapp with session cookie
    let app_url = std::env::var("WEBAPP_URL").unwrap_or_else(|_| "/".to_string());
    let redirect_url = resolve_post_auth_redirect(&app_url, query.state.as_deref());
    let cookie = session_cookie(
        &session_token,
        30 * 24 * 3600,
        should_use_secure_cookie(Some(&headers)),
    );

    let secure = should_use_secure_cookie(Some(&headers));
    let mut response = (StatusCode::FOUND, [("Location", redirect_url.as_str())]).into_response();
    let response_headers = response.headers_mut();
    response_headers.append(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| AuthError {
            error: "session_cookie_failed".to_string(),
            message: "Failed to create session cookie".to_string(),
        })?,
    );
    response_headers.append(
        header::SET_COOKIE,
        HeaderValue::from_str(&clear_oauth_state_cookie(secure)).map_err(|_| AuthError {
            error: "oauth_state_failed".to_string(),
            message: "Failed to clear OAuth state".to_string(),
        })?,
    );
    Ok(response)
}

/// GET /api/auth/me - Return current user from cookie session
async fn me(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    mut user: AuthenticatedUser,
) -> impl IntoResponse {
    // Cookie sessions otherwise keep the photo from the original sign-in forever.
    // Google availability must not prevent an existing session from loading.
    if let Ok(Some(picture)) = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        current_google_picture(&state, &headers, &user.email),
    )
    .await
    {
        if let Ok((stored, _)) = state
            .db
            .upsert_user_on_login(&user.email, &user.name, Some(&picture), "google")
            .await
        {
            user.picture = stored.picture;
        }
    }

    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(AuthMeResponse {
            email: user.email,
            name: user.name,
            username: user.username,
            role: user.role,
            picture: user.picture,
        }),
    )
}

async fn current_google_picture(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    email: &str,
) -> Option<String> {
    let mut credentials = get_calendar_credentials_from_headers(state, headers)
        .await
        .ok()?;
    for attempt in 0..2 {
        let response = GOOGLE_API_CLIENT
            .get("https://www.googleapis.com/oauth2/v3/userinfo")
            .bearer_auth(&credentials.access_token)
            .send()
            .await
            .ok()?;
        if response.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
            let (token, _) = refresh_web_session_access_token(
                state,
                credentials.session_token.as_deref()?,
                credentials.refresh_token.as_deref()?,
            )
            .await
            .ok()?;
            credentials.access_token = token;
            continue;
        }
        let profile: serde_json::Value = response.error_for_status().ok()?.json().await.ok()?;
        if !profile.get("email")?.as_str()?.eq_ignore_ascii_case(email) {
            return None;
        }
        return profile
            .get("picture")?
            .as_str()
            .map(str::trim)
            .filter(|picture| !picture.is_empty())
            .map(str::to_owned);
    }
    None
}

/// GET /api/auth/logout - Clear session cookie and delete session from DB
async fn logout(State(state): State<Arc<AuthState>>, headers: axum::http::HeaderMap) -> Response {
    // Try to extract and delete the session from DB
    if let Some(cookie_header) = headers.get("Cookie").and_then(|v| v.to_str().ok()) {
        if let Some(token) = extract_session_token_from_cookies(cookie_header) {
            if let Err(e) = state.db.delete_web_session(&token).await {
                warn!(error = %e, "Failed to delete web session on logout");
            }
        }
    }

    let cookie = clear_session_cookie(should_use_secure_cookie(Some(&headers)));

    (
        StatusCode::OK,
        [("Set-Cookie", cookie.as_str())],
        Json(serde_json::json!({"status": "logged_out"})),
    )
        .into_response()
}

/// GET /api/auth/calendar/upcoming - Fetch upcoming Google Calendar events
#[utoipa::path(
    get,
    path = "/calendar/upcoming",
    operation_id = "product_get_google_calendar_upcoming",
    summary = "Calendar upcoming",
    params(CalendarUpcomingQuery),
    responses((status = 200, description = "Success", body = Vec<CalendarEvent>))
)]
async fn calendar_upcoming(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    Query(query): Query<CalendarUpcomingQuery>,
) -> Result<Json<Vec<CalendarEvent>>, AuthError> {
    let max_results = query.max_results.unwrap_or(25).clamp(1, 250);

    let now = Utc::now();
    let lookback_hours = query.lookback_hours.unwrap_or(0).clamp(0, 24);
    let future_days = query.future_days.unwrap_or(30).clamp(1, 30);
    let time_min =
        (now - Duration::hours(lookback_hours)).to_rfc3339_opts(SecondsFormat::Secs, true);
    let time_max = (now + Duration::days(future_days)).to_rfc3339_opts(SecondsFormat::Secs, true);

    let mut url =
        reqwest::Url::parse("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .map_err(|error| AuthError {
                error: "invalid_request".to_string(),
                message: format!("Invalid Calendar API URL: {}", error),
            })?;
    url.query_pairs_mut()
        .append_pair("singleEvents", "true")
        .append_pair("orderBy", "startTime")
        .append_pair("timeMin", &time_min)
        .append_pair("timeMax", &time_max)
        .append_pair("showDeleted", "false")
        .append_pair("showHiddenInvitations", "false")
        .append_pair("maxResults", &max_results.to_string())
        .append_pair("maxAttendees", &MAX_CALENDAR_ATTENDEES.to_string())
        .append_pair(
            "fields",
            "items(id,summary,status,recurringEventId,htmlLink,start,end,hangoutLink,conferenceData,attendees,attendeesOmitted)",
        );

    let Some(body) = request_google_calendar_json(&state, &headers, url, false).await? else {
        return Ok(Json(Vec::new()));
    };

    let parsed =
        serde_json::from_str::<GoogleCalendarResponse>(&body).map_err(|error| AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse Calendar API response: {}", error),
        })?;

    let events = parsed
        .items
        .into_iter()
        .map(map_google_calendar_event)
        .collect();

    Ok(Json(events))
}

/// GET /api/auth/calendar/event/:event_id - Fetch a specific Google Calendar event
#[utoipa::path(
    get,
    path = "/calendar/event/{event_id}",
    operation_id = "product_get_google_calendar_event_event_id",
    summary = "Calendar event by id",
    params(("event_id" = String, Path)),
    responses((status = 200, description = "Success", body = Option<CalendarEvent>))
)]
async fn calendar_event_by_id(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    Path(event_id): Path<String>,
) -> Result<Json<Option<CalendarEvent>>, AuthError> {
    let trimmed_event_id = event_id.trim();
    if trimmed_event_id.is_empty() {
        return Ok(Json(None));
    }

    let mut url =
        reqwest::Url::parse("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .map_err(|error| AuthError {
                error: "invalid_request".to_string(),
                message: format!("Invalid Calendar API URL: {}", error),
            })?;
    {
        let mut path_segments = url.path_segments_mut().map_err(|_| AuthError {
            error: "invalid_request".to_string(),
            message: "Failed to build Calendar API event URL".to_string(),
        })?;
        path_segments.push(trimmed_event_id);
    }
    url.query_pairs_mut()
        .append_pair("maxAttendees", &MAX_CALENDAR_ATTENDEES.to_string())
        .append_pair(
            "fields",
            "id,summary,status,recurringEventId,htmlLink,start,end,hangoutLink,conferenceData,attendees,attendeesOmitted",
        );

    let maybe_body = request_google_calendar_json(&state, &headers, url, true).await?;
    let Some(body) = maybe_body else {
        return Ok(Json(None));
    };

    let parsed = serde_json::from_str::<GoogleCalendarItem>(&body).map_err(|error| AuthError {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Calendar API event response: {}", error),
    })?;

    Ok(Json(Some(map_google_calendar_event(parsed))))
}

async fn authorized_email_domains(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    vault_id: &str,
    account_identifier: &str,
) -> Result<Vec<String>, AuthError> {
    Ok(
        authorized_email_account(state, user, vault_id, account_identifier)
            .await?
            .1,
    )
}

async fn authorized_email_account(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    vault_id: &str,
    account_identifier: &str,
) -> Result<(String, Vec<String>), AuthError> {
    let vault_id = vault_id.trim();
    let account_identifier = account_identifier.trim();
    if vault_id.is_empty() || account_identifier.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "vault_id and account_identifier are required".to_string(),
        });
    }

    let account = state
        .db
        .get_vault_account_by_route_identifier(vault_id, account_identifier)
        .await
        .map_err(db_error)?
        .ok_or_else(|| AuthError {
            error: "not_found".to_string(),
            message: "Account not found".to_string(),
        })?;
    let can_access = state
        .db
        .can_access_account_for_user(vault_id, &account.id, &user.email)
        .await
        .map_err(db_error)?;
    if !can_access {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You do not have access to this account".to_string(),
        });
    }

    if !state
        .db
        .account_email_enabled(vault_id)
        .await
        .map_err(db_error)?
    {
        return Err(AuthError {
            error: "feature_disabled".to_string(),
            message: "Account email is disabled for this workspace".to_string(),
        });
    }

    let domains = account_email_matchers(
        state,
        vault_id,
        &account.id,
        account.domain.as_deref(),
        &user.email,
    )
    .await?;
    Ok((account.id, domains))
}

async fn fetch_account_email_thread(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    thread_id: &str,
    mailbox: &str,
    domains: &[String],
) -> Result<Vec<AccountEmailPreview>, AuthError> {
    let mut url = reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads")
        .expect("static Gmail URL");
    url.path_segments_mut().expect("Gmail path").push(thread_id);
    url.query_pairs_mut().append_pair("format", "full");
    let body = request_google_gmail_json(state, headers, url).await?;
    let thread: GmailThread = serde_json::from_str(&body).map_err(|error| AuthError {
        error: "parse_error".into(),
        message: format!("Failed to parse Gmail thread: {}", error),
    })?;
    account_thread_messages(thread.messages, mailbox, domains)
}

/// Paginate conversations, not individual messages. A busy thread cannot crowd
/// every other prospect conversation out of the account overview.
#[utoipa::path(
    get,
    path = "/gmail/account-email-page",
    operation_id = "product_get_google_gmail_account_email_page",
    summary = "Gmail account email page",
    params(GmailAccountEmailPageQuery),
    responses((status = 200, description = "Success", body = AccountEmailPage))
)]
async fn gmail_account_email_page(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Query(query): Query<GmailAccountEmailPageQuery>,
) -> Result<impl IntoResponse, AuthError> {
    let (account_id, domains) =
        authorized_email_account(&state, &user, &query.vault_id, &query.account_identifier).await?;
    let cursor = EmailPageCursor::decode(query.page_token.as_deref())?;
    let mut live = if cursor.gmail_done || domains.is_empty() {
        Ok(AccountEmailPage {
            messages: vec![],
            next_page_token: None,
            failed_thread_ids: vec![],
            sync_error: None,
        })
    } else {
        fetch_account_email_page(
            &state,
            &headers,
            &user.email,
            &domains,
            cursor.gmail.as_deref(),
            "",
        )
        .await
    };
    if let Ok(page) = &mut live {
        attachments::import(
            &state,
            &user,
            &headers,
            &query.vault_id,
            &account_id,
            &mut page.messages,
        )
        .await?;
    }
    let result = archive::save_and_merge_page(
        &state.db,
        &query.vault_id,
        &account_id,
        &user.email,
        &domains,
        cursor,
        live,
    )
    .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)))
}

async fn fetch_account_email_page(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    mailbox: &str,
    domains: &[String],
    page_token: Option<&str>,
    phrase: &str,
) -> Result<AccountEmailPage, AuthError> {
    let mut result = AccountEmailPage {
        messages: vec![],
        next_page_token: None,
        failed_thread_ids: vec![],
        sync_error: None,
    };
    if domains.is_empty() {
        return Ok(result);
    }
    let mut url = reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads")
        .expect("static Gmail URL");
    let mut search = gmail_search_query(domains);
    if !phrase.is_empty() {
        search.push_str(&format!(" \"{}\"", phrase.replace(['\\', '"'], " ")));
    }
    url.query_pairs_mut()
        .append_pair("q", &search)
        .append_pair("maxResults", "8")
        .append_pair("includeSpamTrash", "false");
    if let Some(token) = page_token {
        if token.len() > 2048 {
            return Err(AuthError {
                error: "invalid_request".into(),
                message: "Invalid email page token".into(),
            });
        }
        url.query_pairs_mut().append_pair("pageToken", token);
    }
    let body = request_google_gmail_json(&state, &headers, url).await?;
    let page: GmailThreadListResponse = serde_json::from_str(&body).map_err(|error| AuthError {
        error: "parse_error".into(),
        message: format!("Failed to parse Gmail conversations: {}", error),
    })?;
    result.next_page_token = page.next_page_token;
    let mut requests = tokio::task::JoinSet::new();
    for thread in page.threads {
        let (state, headers, domains) = (Arc::clone(state), headers.clone(), domains.to_vec());
        let mailbox = mailbox.to_owned();
        requests.spawn(async move {
            let messages =
                fetch_account_email_thread(&state, &headers, &thread.id, &mailbox, &domains).await;
            (thread.id, messages)
        });
    }
    while let Some(completed) = requests.join_next().await {
        let (thread_id, messages) = completed.map_err(|_| AuthError {
            error: "server_error".into(),
            message: "Email loading was interrupted. Please retry.".into(),
        })?;
        match messages {
            Ok(mut messages) => result.messages.append(&mut messages),
            // Exact domain verification and visibility checks may intentionally
            // exclude broad Gmail search matches and calendar-only threads.
            Err(error) if error.error == "not_found" => {}
            Err(_) => result.failed_thread_ids.push(thread_id),
        }
    }
    result.messages.sort_by(|a, b| b.sent_at.cmp(&a.sent_at));
    Ok(result)
}

/// Fetch one CID-referenced inline image after the user opens its message.
/// The client immediately imports these bytes through the private workspace
/// image pipeline; arbitrary remote HTML images and tracking pixels never load.
#[utoipa::path(
    get,
    path = "/gmail/account-email-inline-image",
    operation_id = "product_get_google_gmail_account_email_inline_image",
    summary = "Gmail account email inline image",
    params(GmailAccountEmailImageQuery),
    responses((status = 200, description = "Raw inline image bytes; Content-Type identifies the image format", content_type = "image/*"))
)]
async fn gmail_account_email_inline_image(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Query(query): Query<GmailAccountEmailImageQuery>,
) -> Result<impl IntoResponse, AuthError> {
    let domains =
        authorized_email_domains(&state, &user, &query.vault_id, &query.account_identifier).await?;
    let valid_short_id = |value: &str| {
        !value.is_empty()
            && value.len() <= 128
            && value.bytes().all(|byte| byte.is_ascii_hexdigit())
    };
    if !valid_short_id(query.thread_id.trim()) || !valid_short_id(query.message_id.trim()) {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Invalid Gmail message identifier".to_string(),
        });
    }
    let attachment_id = query.attachment_id.trim();
    if attachment_id.is_empty()
        || attachment_id.len() > 4096
        || !attachment_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Invalid Gmail attachment identifier".to_string(),
        });
    }
    let content_id = query.content_id.as_deref().map(normalize_content_id);
    if content_id
        .as_deref()
        .is_some_and(|value| value.is_empty() || value.len() > 512)
    {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Invalid email image content identifier".to_string(),
        });
    }

    let mut thread_url =
        reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads")
            .expect("static Gmail URL");
    thread_url
        .path_segments_mut()
        .expect("Gmail path")
        .push(query.thread_id.trim());
    thread_url.query_pairs_mut().append_pair("format", "full");
    let thread_body = request_google_gmail_json(&state, &headers, thread_url).await?;
    let thread: GmailThread = serde_json::from_str(&thread_body).map_err(|error| AuthError {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Gmail thread: {error}"),
    })?;
    let image = thread
        .messages
        .iter()
        .find(|message| message.id == query.message_id && is_visible_account_email(message, false))
        .and_then(|message| {
            requested_inline_image(
                email_inline_images(message),
                attachment_id,
                content_id.as_deref(),
            )
        })
        .ok_or_else(|| AuthError {
            error: "not_found".to_string(),
            message: "Inline email image not found".to_string(),
        })?;
    // Validate the entire conversation against the account before releasing
    // bytes from an individual message in that conversation.
    account_thread_messages(thread.messages, &user.email, &domains)?;

    let mut attachment_url =
        reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/messages")
            .expect("static Gmail URL");
    attachment_url
        .path_segments_mut()
        .expect("Gmail path")
        .push(query.message_id.trim())
        .push("attachments")
        .push(&image.attachment_id);
    let attachment_body = request_google_gmail_json(&state, &headers, attachment_url).await?;
    let attachment: GmailAttachmentBody =
        serde_json::from_str(&attachment_body).map_err(|error| AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse Gmail inline image: {error}"),
        })?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&attachment.data)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&attachment.data))
        .map_err(|_| AuthError {
            error: "invalid_image_data".to_string(),
            message: "Gmail returned invalid inline image data".to_string(),
        })?;
    if decoded.len() > 8 * 1024 * 1024 {
        return Err(AuthError {
            error: "image_too_large".to_string(),
            message: "Inline email image exceeds the 8MB image limit".to_string(),
        });
    }

    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(AccountEmailInlineImageData {
            file_name: image.file_name,
            content_type: image.content_type,
            data_base64: base64::engine::general_purpose::STANDARD.encode(decoded),
        }),
    ))
}

/// GET /api/auth/gmail/account-emails - Fetch recent email exchanged with one authorized account.
#[utoipa::path(
    get,
    path = "/gmail/account-emails",
    operation_id = "product_get_google_gmail_account_emails",
    summary = "Gmail account emails",
    params(GmailAccountEmailsQuery),
    responses((status = 200, description = "Success", body = Vec<AccountEmailPreview>))
)]
async fn gmail_account_emails(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Query(query): Query<GmailAccountEmailsQuery>,
) -> Result<Json<Vec<AccountEmailPreview>>, AuthError> {
    let (account_id, domains) =
        authorized_email_account(&state, &user, &query.vault_id, &query.account_identifier).await?;
    if let Some(thread_id) = query.thread_id.as_deref() {
        if thread_id.trim().is_empty()
            || thread_id.len() > 128
            || !thread_id
                .trim()
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(AuthError {
                error: "invalid_request".into(),
                message: "Invalid Gmail thread ID".into(),
            });
        }
    }
    let mut live = fetch_account_emails(&state, &headers, &query, &user.email, &domains).await;
    if let Ok(messages) = &mut live {
        attachments::import(
            &state,
            &user,
            &headers,
            &query.vault_id,
            &account_id,
            messages,
        )
        .await?;
        state
            .db
            .archive_account_emails(&query.vault_id, &account_id, &user.email, messages)
            .await
            .map_err(db_error)?;
    }
    let mut saved = if let Some(thread_id) = query.thread_id.as_deref() {
        state
            .db
            .archived_email_threads(
                &query.vault_id,
                &account_id,
                &user.email,
                &[thread_id.trim().to_string()],
            )
            .await
            .map_err(db_error)?
    } else {
        archive::matching_saved_page(
            &state.db,
            &query.vault_id,
            &account_id,
            &user.email,
            &domains,
            None,
        )
        .await?
        .0
    };
    let (messages, failure) = match live {
        Ok(messages) => (messages, None),
        Err(error) => (vec![], Some(error)),
    };
    saved = archive::merge_matching_threads(messages, saved, &domains);
    if let Some(error) = failure.filter(|_| saved.is_empty()) {
        return Err(error);
    }
    if query.thread_id.is_none() {
        saved.truncate(query.max_results.unwrap_or(8).clamp(1, 8));
    }
    Ok(Json(saved))
}

async fn fetch_account_emails(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    query: &GmailAccountEmailsQuery,
    mailbox: &str,
    domains: &[String],
) -> Result<Vec<AccountEmailPreview>, AuthError> {
    if domains.is_empty() {
        return Ok(Vec::new());
    }

    let max_results = query.max_results.unwrap_or(8).clamp(1, 8);
    if let Some(thread_id) = query.thread_id.as_deref() {
        let thread_id = thread_id.trim();
        if thread_id.is_empty()
            || thread_id.len() > 128
            || !thread_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(AuthError {
                error: "invalid_request".to_string(),
                message: "Invalid Gmail thread ID".to_string(),
            });
        }
        let mut url = reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads")
            .expect("static Gmail URL");
        url.path_segments_mut()
            .expect("Gmail URL supports segments")
            .push(thread_id);
        url.query_pairs_mut().append_pair("format", "full");
        let body = request_google_gmail_json(&state, &headers, url).await?;
        let thread = serde_json::from_str::<GmailThread>(&body).map_err(|error| AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse Gmail thread: {}", error),
        })?;
        return account_thread_messages(thread.messages, mailbox, domains);
    }
    let candidate_limit = (max_results * 3).clamp(8, 24);
    let mut list_url = reqwest::Url::parse(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    )
    .map_err(|error| AuthError {
        error: "invalid_request".to_string(),
        message: format!("Invalid Gmail API URL: {}", error),
    })?;
    list_url
        .query_pairs_mut()
        .append_pair("q", &gmail_search_query(&domains))
        .append_pair("maxResults", &candidate_limit.to_string())
        .append_pair("includeSpamTrash", "false");
    // Keep list metadata so searches with no matching messages still have a
    // JSON response, instead of projecting only an absent messages(id) field.

    let list_body = request_google_gmail_json(&state, &headers, list_url).await?;
    let list = serde_json::from_str::<GmailMessageListResponse>(&list_body).map_err(|error| {
        AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse Gmail message list: {}", error),
        }
    })?;

    let mut previews = Vec::new();
    for message_ref in list.messages {
        if previews.len() >= max_results {
            break;
        }
        let mut message_url =
            reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/messages")
                .map_err(|error| AuthError {
                    error: "invalid_request".to_string(),
                    message: format!("Invalid Gmail API URL: {}", error),
                })?;
        message_url
            .path_segments_mut()
            .map_err(|_| AuthError {
                error: "invalid_request".to_string(),
                message: "Failed to build Gmail message URL".to_string(),
            })?
            .push(&message_ref.id);
        message_url
            .query_pairs_mut()
            .append_pair("format", "full")
            .append_pair(
                "fields",
                "id,threadId,labelIds,internalDate,snippet,payload",
            );

        let message_body = request_google_gmail_json(&state, &headers, message_url).await?;
        let message =
            serde_json::from_str::<GmailMessage>(&message_body).map_err(|error| AuthError {
                error: "parse_error".to_string(),
                message: format!("Failed to parse Gmail message: {}", error),
            })?;
        if !message_matches_account(&message, &domains)
            || !is_visible_account_email(&message, false)
        {
            continue;
        }
        previews.push(account_email_message(&message, mailbox, domains, true));
    }

    previews.sort_by(|left, right| right.sent_at.cmp(&left.sent_at));
    previews.truncate(max_results);
    Ok(previews)
}

fn db_error(error: impl std::fmt::Display) -> AuthError {
    AuthError {
        error: "db_error".to_string(),
        message: error.to_string(),
    }
}

fn calendar_sync_lock_key(owner_email: &str, vault_id: &str) -> String {
    format!(
        "{}:{}",
        owner_email.trim().to_ascii_lowercase(),
        vault_id.trim()
    )
}

fn calendar_sync_config_fingerprint(config: &CalendarMetricsConfigInput) -> String {
    let mut internal_domains = config.internal_domains.clone();
    let mut partner_domains = config.partner_domains.clone();
    let mut ignored_domains = config.ignored_domains.clone();
    internal_domains.sort();
    partner_domains.sort();
    ignored_domains.sort();

    let mut hasher = Sha256::new();
    for enabled in [
        config.include_internal_meetings,
        config.include_partner_meetings,
        config.include_external_meetings,
        config.include_unaccepted_internal_meetings,
        config.include_unaccepted_partner_meetings,
        config.include_unaccepted_external_meetings,
    ] {
        hasher.update(if enabled { b"1" } else { b"0" });
        hasher.update([0]);
    }
    for domain in internal_domains {
        hasher.update(domain.as_bytes());
        hasher.update([0]);
    }
    hasher.update([2]);
    for domain in partner_domains {
        hasher.update(domain.as_bytes());
        hasher.update([0]);
    }
    hasher.update([1]);
    for domain in ignored_domains {
        hasher.update(domain.as_bytes());
        hasher.update([0]);
    }

    let digest = hasher.finalize();
    let mut suffix = String::with_capacity(24);
    for byte in digest.iter().take(12) {
        suffix.push_str(&format!("{:02x}", byte));
    }
    suffix
}

fn calendar_sync_cache_key(
    owner_email: &str,
    vault_id: &str,
    config: &CalendarMetricsConfigInput,
) -> String {
    format!(
        "{}:{}:{}",
        owner_email.trim().to_ascii_lowercase(),
        vault_id.trim(),
        calendar_sync_config_fingerprint(config)
    )
}

async fn calendar_sync_lock_for_key(key: &str) -> Arc<TokioMutex<()>> {
    let mut locks = CALENDAR_SYNC_LOCKS.lock().await;
    locks
        .entry(key.to_string())
        .or_insert_with(|| Arc::new(TokioMutex::new(())))
        .clone()
}

async fn cached_calendar_sync_response(
    key: &str,
    now_ts: i64,
) -> Option<CalendarServerSyncResponse> {
    let recent = CALENDAR_SYNC_RECENT_RESULTS.lock().await;
    recent.get(key).and_then(|entry| {
        (now_ts - entry.finished_at <= CALENDAR_SYNC_SERVER_COOLDOWN_SECONDS)
            .then(|| entry.response.clone())
    })
}

async fn store_calendar_sync_response(key: &str, response: &CalendarServerSyncResponse) {
    let mut recent = CALENDAR_SYNC_RECENT_RESULTS.lock().await;
    recent.insert(
        key.to_string(),
        CalendarSyncRecentResult {
            finished_at: Utc::now().timestamp(),
            response: response.clone(),
        },
    );
}

fn stable_calendar_id(prefix: &str, parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.trim().to_ascii_lowercase().as_bytes());
        hasher.update([0]);
    }
    let digest = hasher.finalize();
    let mut suffix = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        suffix.push_str(&format!("{:02x}", byte));
    }
    format!("{}{}", prefix, suffix)
}

fn email_domain_lower(email: &str) -> Option<String> {
    let (_, domain) = email.trim().split_once('@')?;
    let domain = domain.trim().to_ascii_lowercase();
    (!domain.is_empty()).then_some(domain)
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
    let mut domains = DEFAULT_CALENDAR_IGNORED_DOMAINS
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
    partner_domains
        .iter()
        .any(|partner| normalized == *partner || normalized.ends_with(&format!(".{}", partner)))
}

fn is_domain_denied_for_auto_account(domain: &str) -> bool {
    let normalized = domain.trim().to_ascii_lowercase();
    normalized.is_empty()
        || normalized == "gmail.com"
        || normalized == "googlemail.com"
        || normalized == "icloud.com"
        || normalized == "me.com"
        || normalized == "outlook.com"
        || normalized == "hotmail.com"
        || normalized == "live.com"
        || normalized == "yahoo.com"
        || normalized == "zoom.us"
        || normalized == "google.com"
        || normalized == "resource.calendar.google.com"
        || normalized == "microsoft.com"
        || normalized == "teams.microsoft.com"
}

fn classify_calendar_event(
    event: &CalendarEvent,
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
        if domain_matches_partner_domains(&domain, ignored_domains) {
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

fn owner_response_status_for_event(event: &CalendarEvent, owner_email: &str) -> Option<String> {
    let owner_only_attendees = !event.attendees_omitted
        && !event.attendees.is_empty()
        && event
            .attendees
            .iter()
            .all(|attendee| attendee.is_self || attendee.email.eq_ignore_ascii_case(owner_email));
    if owner_only_attendees {
        return None;
    }

    let mut owner_email_response_status = None;
    for attendee in &event.attendees {
        let normalized = attendee
            .response_status
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_ascii_lowercase());

        if attendee.is_self && normalized.is_some() {
            return normalized;
        }
        if attendee.email.eq_ignore_ascii_case(owner_email) && normalized.is_some() {
            owner_email_response_status = normalized;
        }
    }

    owner_email_response_status.or_else(|| {
        if event.attendees.is_empty() {
            Some("accepted".to_string())
        } else {
            None
        }
    })
}

fn calendar_session_status_for_event(event: &CalendarEvent, owner_email: &str) -> String {
    let event_status = event
        .status
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("confirmed")
        .to_ascii_lowercase();

    if event_status == "cancelled" || event_status == "canceled" {
        return "cancelled".to_string();
    }

    if owner_response_status_for_event(event, owner_email).as_deref() == Some("declined") {
        return "declined".to_string();
    }

    event_status
}

fn collect_non_owner_attendee_domains(
    event: &CalendarEvent,
    owner_email: &str,
    internal_domains: &[String],
    ignored_domains: &[String],
) -> Vec<String> {
    let Some(owner_domain) = email_domain_lower(owner_email) else {
        return Vec::new();
    };
    let mut domains = Vec::new();
    for attendee in &event.attendees {
        let Some(domain) = email_domain_lower(&attendee.email) else {
            continue;
        };
        if domain == owner_domain
            || is_domain_denied_for_auto_account(&domain)
            || domain_matches_partner_domains(&domain, internal_domains)
            || domain_matches_partner_domains(&domain, ignored_domains)
        {
            continue;
        }
        if !domains.contains(&domain) {
            domains.push(domain);
        }
    }
    domains
}

fn infer_account_name_from_domain(domain: &str) -> String {
    let normalized = domain
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_end_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();

    let root = normalized.split('.').next().unwrap_or(&normalized);
    let words = root
        .split(['-', '_'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();

    if words.is_empty() {
        "New Account".to_string()
    } else {
        words.join(" ")
    }
}

fn infer_display_name_from_email(email: &str) -> String {
    let local_part = email.split('@').next().unwrap_or(email);
    let name = local_part
        .split(['.', '_', '-'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    first.to_uppercase().collect::<String>() + &chars.as_str().to_lowercase()
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    if name.is_empty() {
        email.to_string()
    } else {
        name
    }
}

fn stable_person_id(vault_id: &str, canonical_email: &str) -> String {
    format!(
        "person:{}:{}",
        vault_id.trim(),
        canonical_email.trim().to_ascii_lowercase()
    )
}

fn stable_session_person_id(vault_id: &str, session_id: &str, person_id: &str) -> String {
    format!(
        "session_person:{}:{}:{}",
        vault_id.trim(),
        session_id.trim(),
        person_id.trim()
    )
}

fn stable_account_person_id(vault_id: &str, account_id: &str, person_id: &str) -> String {
    format!(
        "account_person:{}:{}:{}",
        vault_id.trim(),
        account_id.trim(),
        person_id.trim()
    )
}

fn parse_calendar_timestamp_seconds(value: &str) -> Option<i64> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(dt.timestamp());
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return date
            .and_hms_opt(0, 0, 0)
            .map(|naive| naive.and_utc().timestamp());
    }
    None
}

async fn fetch_calendar_events(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    max_results: usize,
) -> Result<Vec<CalendarEvent>, AuthError> {
    let max_results = max_results.clamp(1, 250);
    let now = Utc::now();
    let time_min = now.to_rfc3339_opts(SecondsFormat::Secs, true);
    let time_max = (now + Duration::days(30)).to_rfc3339_opts(SecondsFormat::Secs, true);

    let mut url =
        reqwest::Url::parse("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .map_err(|error| AuthError {
                error: "invalid_request".to_string(),
                message: format!("Invalid Calendar API URL: {}", error),
            })?;
    url.query_pairs_mut()
        .append_pair("singleEvents", "true")
        .append_pair("orderBy", "startTime")
        .append_pair("timeMin", &time_min)
        .append_pair("timeMax", &time_max)
        .append_pair("showDeleted", "false")
        .append_pair("showHiddenInvitations", "true")
        .append_pair("maxResults", &max_results.to_string())
        .append_pair("maxAttendees", &MAX_CALENDAR_ATTENDEES.to_string())
        .append_pair(
            "fields",
            "items(id,summary,status,recurringEventId,htmlLink,start,end,hangoutLink,conferenceData,attendees,attendeesOmitted)",
        );

    let Some(body) = request_google_calendar_json(state, headers, url, false).await? else {
        return Ok(Vec::new());
    };
    let parsed =
        serde_json::from_str::<GoogleCalendarResponse>(&body).map_err(|error| AuthError {
            error: "parse_error".to_string(),
            message: format!("Failed to parse Calendar API response: {}", error),
        })?;

    Ok(parsed
        .items
        .into_iter()
        .map(map_google_calendar_event)
        .collect())
}

async fn fetch_calendar_event_with_attendee_limit(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    event_id: &str,
    max_attendees: usize,
) -> Result<Option<CalendarEvent>, AuthError> {
    let trimmed_event_id = event_id.trim();
    if trimmed_event_id.is_empty() {
        return Ok(None);
    }

    let mut url =
        reqwest::Url::parse("https://www.googleapis.com/calendar/v3/calendars/primary/events")
            .map_err(|error| AuthError {
                error: "invalid_request".to_string(),
                message: format!("Invalid Calendar API URL: {}", error),
            })?;
    {
        let mut path_segments = url.path_segments_mut().map_err(|_| AuthError {
            error: "invalid_request".to_string(),
            message: "Failed to build Calendar API event URL".to_string(),
        })?;
        path_segments.push(trimmed_event_id);
    }
    url.query_pairs_mut()
        .append_pair("maxAttendees", &max_attendees.max(1).to_string())
        .append_pair(
            "fields",
            "id,summary,status,recurringEventId,htmlLink,start,end,hangoutLink,conferenceData,attendees,attendeesOmitted",
        );

    let Some(body) = request_google_calendar_json(state, headers, url, true).await? else {
        return Ok(None);
    };
    let parsed = serde_json::from_str::<GoogleCalendarItem>(&body).map_err(|error| AuthError {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Calendar API event response: {}", error),
    })?;
    Ok(Some(map_google_calendar_event(parsed)))
}

async fn fetch_calendar_event(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    event_id: &str,
) -> Result<Option<CalendarEvent>, AuthError> {
    fetch_calendar_event_with_attendee_limit(state, headers, event_id, MAX_CALENDAR_ATTENDEES).await
}

async fn fetch_calendar_participant_event_for_owner_status(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    event: &CalendarEvent,
) -> Result<Option<CalendarEvent>, AuthError> {
    if !event.attendees_omitted {
        return Ok(None);
    }

    fetch_calendar_event_with_attendee_limit(
        state,
        headers,
        &event.id,
        PARTICIPANT_ONLY_CALENDAR_ATTENDEES,
    )
    .await
}

async fn resolve_calendar_vault_id(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    requested_vault_id: Option<&str>,
) -> Result<String, AuthError> {
    if let Some(vault_id) = requested_vault_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let can_write = state
            .db
            .can_write_vault_direct(vault_id, &user.email)
            .await
            .map_err(db_error)?;
        if can_write {
            return Ok(vault_id.to_string());
        }
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "You do not have write access to this workspace.".to_string(),
        });
    }

    let mut vaults = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .map_err(db_error)?;
    vaults.sort_by(|a, b| {
        a.name
            .cmp(&b.name)
            .then_with(|| a.vault_id.cmp(&b.vault_id))
    });
    for vault in vaults {
        if state
            .db
            .can_write_vault_direct(&vault.vault_id, &user.email)
            .await
            .map_err(db_error)?
        {
            return Ok(vault.vault_id);
        }
    }

    Err(AuthError {
        error: "forbidden".to_string(),
        message: "No explicitly writable workspace is available for calendar sync.".to_string(),
    })
}

async fn default_calendar_config_for_vault(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    vault_id: &str,
    mut config: CalendarMetricsConfigInput,
) -> CalendarMetricsConfigInput {
    if config.internal_domains.is_empty()
        || config.partner_domains.is_empty()
        || config.ignored_domains.is_empty()
    {
        if let Ok(vaults) = state
            .db
            .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
            .await
        {
            if let Some(vault) = vaults.into_iter().find(|vault| vault.vault_id == vault_id) {
                if let Some(rules) = vault.calendar_domain_rules {
                    if config.internal_domains.is_empty() {
                        config.internal_domains = rules.internal_domains;
                    }
                    if config.partner_domains.is_empty() {
                        config.partner_domains = rules.partner_domains;
                    }
                    if config.ignored_domains.is_empty() {
                        config.ignored_domains = rules.ignored_domains;
                    }
                }
            }
        }
    }
    config.internal_domains = normalize_partner_domains(&config.internal_domains);
    config.partner_domains = normalize_partner_domains(&config.partner_domains);
    config.ignored_domains = normalize_ignored_domains(&config.ignored_domains);
    config
}

fn should_include_event_for_calendar_sync(
    event: &CalendarEvent,
    owner_email: &str,
    meeting_class: MeetingClass,
    config: &CalendarMetricsConfigInput,
) -> bool {
    match meeting_class {
        MeetingClass::Internal if !config.include_internal_meetings => return false,
        MeetingClass::Partner if !config.include_partner_meetings => return false,
        MeetingClass::External if !config.include_external_meetings => return false,
        _ => {}
    }

    let owner_status =
        owner_response_status_for_event(event, owner_email).map(|value| value.to_ascii_lowercase());
    if matches!(owner_status.as_deref(), Some("accepted")) {
        return true;
    }

    match meeting_class {
        MeetingClass::Internal => config.include_unaccepted_internal_meetings,
        MeetingClass::Partner => config.include_unaccepted_partner_meetings,
        MeetingClass::External => config.include_unaccepted_external_meetings,
    }
}

fn session_mutation(
    session: &CloudSession,
    server_seq: i64,
    server_ts: i64,
) -> Option<SyncMessage> {
    let vault_id = session.vault_id.clone()?.trim().to_string();
    if vault_id.is_empty() {
        return None;
    }
    Some(SyncMessage::Session(ida_sync::SessionMutation {
        action: MutationAction::Update,
        id: session.id.clone(),
        data: Some(ida_sync::SessionData {
            account_id: session.account_id.clone(),
            owner_email: session.owner_email.clone(),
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
            vault_id,
            updated_at: session.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: Some(server_seq),
        server_ts: Some(server_ts),
    }))
}

pub(crate) fn account_mutation(
    account: &CloudAccount,
    server_seq: i64,
    server_ts: i64,
) -> Option<SyncMessage> {
    let vault_id = account.vault_id.clone()?.trim().to_string();
    if vault_id.is_empty() {
        return None;
    }
    Some(SyncMessage::Account(ida_sync::AccountMutation {
        action: MutationAction::Update,
        id: account.id.clone(),
        data: Some(ida_sync::AccountData {
            name: account.name.clone(),
            slug: account.slug.clone().unwrap_or_default(),
            domain: account.domain.clone(),
            industry: account.industry.clone(),
            stage: account.stage.clone(),
            disqualified_reason: account.disqualified_reason.clone(),
            estimated_deal_size: account.estimated_deal_size,
            priority: account.priority.clone(),
            people_overrides: account.people_overrides.clone(),
            custom_properties: account.custom_properties.clone(),
            assignees: account.assignees.clone(),
            vault_id: Some(vault_id),
            created_at: account.created_at,
            updated_at: account.updated_at,
        }),
        mutation_id: None,
        device_id: None,
        client_ts: None,
        origin_connection_id: None,
        server_seq: Some(server_seq),
        server_ts: Some(server_ts),
    }))
}

async fn broadcast_vault_mutation(
    state: &Arc<AuthState>,
    actor_email: &str,
    vault_id: &str,
    message: SyncMessage,
) -> Result<(), AuthError> {
    let message_json = serde_json::to_string(&message).map_err(|error| AuthError {
        error: "parse_error".to_string(),
        message: format!("Failed to serialize realtime mutation: {}", error),
    })?;
    let server_seq = match &message {
        SyncMessage::Session(m) => m.server_seq,
        SyncMessage::Account(m) => m.server_seq,
        SyncMessage::Person(m) => m.server_seq,
        SyncMessage::AccountPerson(m) => m.server_seq,
        SyncMessage::SessionPerson(m) => m.server_seq,
        _ => None,
    }
    .unwrap_or(0);

    state
        .db
        .log_realtime_mutation(
            "vault",
            Some(vault_id),
            actor_email,
            server_seq,
            &message_json,
        )
        .await
        .map_err(db_error)?;
    state
        .db
        .notify_realtime_broadcast_scope("vault", None, Some(vault_id), &message_json)
        .await
        .map_err(db_error)?;
    Ok(())
}

async fn broadcast_session(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    session: &CloudSession,
) -> Result<(), AuthError> {
    let Some(vault_id) = session.vault_id.as_deref() else {
        return Ok(());
    };
    let server_seq = state.db.next_realtime_sequence().await.map_err(db_error)?;
    let server_ts = Utc::now().timestamp_millis();
    if let Some(message) = session_mutation(session, server_seq, server_ts) {
        broadcast_vault_mutation(state, &user.email, vault_id, message).await?;
    }
    Ok(())
}

async fn broadcast_account(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    account: &CloudAccount,
) -> Result<(), AuthError> {
    let Some(vault_id) = account.vault_id.as_deref() else {
        return Ok(());
    };
    let server_seq = state.db.next_realtime_sequence().await.map_err(db_error)?;
    let server_ts = Utc::now().timestamp_millis();
    if let Some(message) = account_mutation(account, server_seq, server_ts) {
        broadcast_vault_mutation(state, &user.email, vault_id, message).await?;
    }
    Ok(())
}

/// Adds the calendar owner and vault-member attendees to an account's assignees
/// list (additive only).
/// Returns the refreshed account if anything changed, so callers can broadcast it.
async fn seed_account_assignees_from_attendees(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    account_id: &str,
    event: &CalendarEvent,
    vault_member_emails: &HashSet<String>,
    now_ts: i64,
) -> Result<Option<CloudAccount>, AuthError> {
    let mut calendar_assignee_emails: Vec<String> = Vec::new();
    let mut seen = HashSet::<String>::new();
    let calendar_owner_email = user.email.trim().to_ascii_lowercase();
    if !calendar_owner_email.is_empty() && calendar_owner_email.contains('@') {
        seen.insert(calendar_owner_email.clone());
        calendar_assignee_emails.push(calendar_owner_email);
    }

    for attendee in &event.attendees {
        let email = attendee.email.trim().to_ascii_lowercase();
        if email.is_empty() || !email.contains('@') {
            continue;
        }
        if !vault_member_emails.contains(&email) {
            continue;
        }
        if seen.insert(email.clone()) {
            calendar_assignee_emails.push(email);
        }
    }
    if calendar_assignee_emails.is_empty() {
        return Ok(None);
    }

    let Some(account) = state
        .db
        .get_account_by_id(&user.email, account_id)
        .await
        .map_err(db_error)?
    else {
        return Ok(None);
    };

    let mut next_assignees = account.assignees.clone();
    let mut existing: HashSet<String> = next_assignees
        .iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect();
    let mut changed = false;
    for email in calendar_assignee_emails {
        if existing.insert(email.clone()) {
            next_assignees.push(email);
            changed = true;
        }
    }
    if !changed {
        return Ok(None);
    }

    state
        .db
        .set_account_assignees(account_id, &next_assignees, now_ts)
        .await
        .map_err(db_error)?;
    state
        .db
        .get_account_by_id(&user.email, account_id)
        .await
        .map_err(db_error)
}

async fn broadcast_pending_calendar_people_mutations(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    pending: Vec<PendingCalendarPeopleMutation>,
) -> Result<(), AuthError> {
    for mutation in pending {
        let vault_id = mutation.vault_id().to_string();
        let server_seq = state.db.next_realtime_sequence().await.map_err(db_error)?;
        let server_ts = Utc::now().timestamp_millis();
        let message = mutation.into_sync_message(server_seq, server_ts);
        broadcast_vault_mutation(state, &user.email, &vault_id, message).await?;
    }
    Ok(())
}

async fn ingest_calendar_attendees_for_session(
    state: &Arc<AuthState>,
    vault_id: &str,
    session_id: &str,
    account_id: Option<&str>,
    owner_email: &str,
    event: &CalendarEvent,
    now_ts: i64,
) -> Result<Vec<PendingCalendarPeopleMutation>, AuthError> {
    if event.attendees.is_empty() && !event.attendees_omitted {
        return Ok(Vec::new());
    }

    let owner_email_normalized = owner_email.trim().to_ascii_lowercase();
    let mut pending = Vec::new();
    let mut seen_people = HashSet::<String>::new();

    for attendee in &event.attendees {
        let canonical_email = attendee.email.trim().to_ascii_lowercase();
        if canonical_email.is_empty() || !canonical_email.contains('@') {
            continue;
        }
        if email_domain_lower(&canonical_email).as_deref() == Some("resource.calendar.google.com") {
            continue;
        }
        if !seen_people.insert(canonical_email.clone()) {
            continue;
        }

        let is_self = attendee.is_self || canonical_email == owner_email_normalized;
        let display_name = attendee
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| infer_display_name_from_email(&canonical_email));
        let existing_display_name = state
            .db
            .get_person_by_email(vault_id, &canonical_email)
            .await
            .map_err(db_error)?
            .and_then(|(_, _, name, _, _, _, _, _)| {
                name.map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty())
            });
        let name_for_upsert = existing_display_name
            .as_deref()
            .unwrap_or(display_name.as_str());
        let requested_person_id = stable_person_id(vault_id, &canonical_email);
        let (resolved_person_id, person_changed) = state
            .db
            .upsert_person_if_changed(
                &requested_person_id,
                vault_id,
                &canonical_email,
                Some(name_for_upsert),
                None,
                is_self,
                is_self.then_some(canonical_email.as_str()),
                now_ts,
                now_ts,
            )
            .await
            .map_err(db_error)?;

        if person_changed {
            if let Some((
                id,
                canonical_email,
                name,
                title,
                is_internal,
                internal_user_email,
                created_at,
                updated_at,
            )) = state
                .db
                .get_person_by_email(vault_id, &canonical_email)
                .await
                .map_err(db_error)?
            {
                pending.push(PendingCalendarPeopleMutation::Person {
                    id,
                    vault_id: vault_id.to_string(),
                    canonical_email,
                    name,
                    title,
                    is_internal,
                    internal_user_email,
                    created_at,
                    updated_at,
                });
            }
        }

        let requested_session_person_id =
            stable_session_person_id(vault_id, session_id, &resolved_person_id);
        let (resolved_session_person_id, session_person_changed) = state
            .db
            .upsert_session_person_if_changed(
                &requested_session_person_id,
                vault_id,
                session_id,
                &resolved_person_id,
                attendee.response_status.as_deref(),
                is_self,
                event.attendees_omitted,
                Some(&event.id),
                now_ts,
                now_ts,
            )
            .await
            .map_err(db_error)?;
        if session_person_changed {
            if let Some((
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
            )) = state
                .db
                .get_session_person_by_id(&resolved_session_person_id)
                .await
                .map_err(db_error)?
            {
                pending.push(PendingCalendarPeopleMutation::SessionPerson {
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
                });
            }
        }

        if let Some(account_id) = account_id.map(str::trim).filter(|value| !value.is_empty()) {
            let requested_account_person_id =
                stable_account_person_id(vault_id, account_id, &resolved_person_id);
            let (resolved_account_person_id, account_person_changed) = state
                .db
                .upsert_account_person_if_changed(
                    &requested_account_person_id,
                    vault_id,
                    account_id,
                    &resolved_person_id,
                    None,
                    now_ts,
                    now_ts,
                )
                .await
                .map_err(db_error)?;
            if account_person_changed {
                if let Some((
                    id,
                    vault_id,
                    account_id,
                    person_id,
                    override_role,
                    created_at,
                    updated_at,
                )) = state
                    .db
                    .get_account_person_by_id(&resolved_account_person_id)
                    .await
                    .map_err(db_error)?
                {
                    pending.push(PendingCalendarPeopleMutation::AccountPerson {
                        id,
                        vault_id,
                        account_id,
                        person_id,
                        override_role,
                        created_at,
                        updated_at,
                    });
                }
            }
        }
    }

    Ok(pending)
}

async fn get_or_create_account_for_domain(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    vault_id: &str,
    domain: &str,
    now_ts: i64,
) -> Result<(String, Option<CloudAccount>), AuthError> {
    if let Some(account) = state
        .db
        .find_vault_account_by_normalized_domain(vault_id, domain)
        .await
        .map_err(db_error)?
    {
        return Ok((account.id, None));
    }

    let account_id =
        ida_sync::stable_domain_account_id(vault_id, domain).ok_or_else(|| AuthError {
            error: "invalid_domain".to_string(),
            message: "Calendar attendee domain is invalid".to_string(),
        })?;
    let account_name = infer_account_name_from_domain(domain);
    crate::account_research::create_calendar_account(
        state.db.get_pool(),
        &user.email,
        &account_id,
        &account_name,
        vault_id,
        domain,
        now_ts,
    )
    .await
    .map_err(db_error)?;

    let account = state
        .db
        .get_account_by_id(&user.email, &account_id)
        .await
        .map_err(db_error)?;

    Ok((account_id, account))
}

async fn run_server_calendar_sync(
    state: Arc<AuthState>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    request: CalendarSyncRequest,
) -> Result<CalendarServerSyncResponse, AuthError> {
    let vault_id = resolve_calendar_vault_id(&state, &user, request.vault_id.as_deref()).await?;
    let force_refresh = request.force_refresh;
    if let Err(error) = state
        .db
        .upsert_calendar_sync_state_selected_vault(
            &user.email,
            "google",
            "primary",
            &vault_id,
            Utc::now().timestamp(),
        )
        .await
    {
        warn!(
            email = %user.email,
            vault_id = %vault_id,
            error = %error,
            "Failed to remember selected calendar sync vault"
        );
    }
    let config = default_calendar_config_for_vault(
        &state,
        &user,
        &vault_id,
        request.calendar_metrics_config.unwrap_or_default(),
    )
    .await;
    let lock_key = calendar_sync_lock_key(&user.email, &vault_id);
    let cache_key = calendar_sync_cache_key(&user.email, &vault_id, &config);
    let sync_lock = calendar_sync_lock_for_key(&lock_key).await;
    let _sync_guard = sync_lock.lock().await;
    let now_ts = Utc::now().timestamp();

    info!(
        email = %user.email,
        vault_id = %vault_id,
        force_refresh,
        "Starting server calendar sync"
    );

    if !force_refresh {
        if let Some(response) = cached_calendar_sync_response(&cache_key, now_ts).await {
            info!(
                email = %user.email,
                vault_id = %vault_id,
                changed_session_count = response.changed_session_count,
                fetched_event_count = response.fetched_event_count,
                materialized_session_count = response.materialized_session_count,
                "Returning cached server calendar sync result"
            );
            return Ok(response);
        }
    }

    let events = fetch_calendar_events(&state, &headers, 200).await?;
    let fetched_event_count = events.len();
    info!(
        email = %user.email,
        vault_id = %vault_id,
        fetched_event_count,
        "Fetched Google Calendar events for server sync"
    );
    let vault_member_emails: HashSet<String> =
        match state.db.list_vault_members_with_profile(&vault_id).await {
            Ok(members) => members
                .into_iter()
                .map(|member| member.email.trim().to_ascii_lowercase())
                .filter(|email| !email.is_empty())
                .collect(),
            Err(error) => {
                warn!(
                    email = %user.email,
                    vault_id = %vault_id,
                    error = %error,
                    "Failed to load vault members for calendar attendee auto-assignment"
                );
                HashSet::new()
            }
        };

    let mut changed_session_count = 0;
    let mut materialized_session_count = 0;
    let mut seen_event_ids = HashSet::<String>::new();
    let mut created_or_updated_sessions = Vec::<CloudSession>::new();
    let mut accounts_to_broadcast = HashMap::<String, CloudAccount>::new();
    let mut pending_people_mutations = Vec::<PendingCalendarPeopleMutation>::new();

    for event in &events {
        if event.id.trim().is_empty() || event.summary.trim().is_empty() {
            continue;
        }
        seen_event_ids.insert(event.id.clone());

        let participant_event =
            fetch_calendar_participant_event_for_owner_status(&state, &headers, event).await?;
        let status_event = participant_event.as_ref().unwrap_or(event);
        let session_status = calendar_session_status_for_event(status_event, &user.email);
        let meeting_class = classify_calendar_event(
            event,
            &user.email,
            &config.internal_domains,
            &config.partner_domains,
            &config.ignored_domains,
        );

        if session_status == "cancelled" {
            if let Some(session) = state
                .db
                .get_session_by_calendar_event_for_owner(&user.email, &vault_id, &event.id)
                .await
                .map_err(db_error)?
            {
                if let Some(updated) = state
                    .db
                    .set_session_calendar_status_for_owner(
                        &user.email,
                        &session.id,
                        session_status.as_str(),
                        now_ts,
                    )
                    .await
                    .map_err(db_error)?
                {
                    created_or_updated_sessions.push(updated);
                    changed_session_count += 1;
                }
            }
            continue;
        }

        let existing_session = state
            .db
            .get_session_by_calendar_event_for_owner(&user.email, &vault_id, &event.id)
            .await
            .map_err(db_error)?;

        let should_materialize_event = meeting_class
            .map(|meeting_class| {
                should_include_event_for_calendar_sync(
                    status_event,
                    &user.email,
                    meeting_class,
                    &config,
                )
            })
            .unwrap_or(false);

        if !should_materialize_event {
            if let Some(session) = existing_session.as_ref() {
                if let Some(updated) = state
                    .db
                    .sync_session_calendar_event_for_owner(
                        &user.email,
                        &session.id,
                        &event.summary,
                        &event.start,
                        &event.end,
                        Some(session_status.as_str()),
                        meeting_class.map(MeetingClass::as_str),
                        now_ts,
                    )
                    .await
                    .map_err(db_error)?
                {
                    created_or_updated_sessions.push(updated);
                    changed_session_count += 1;
                }

                pending_people_mutations.extend(
                    ingest_calendar_attendees_for_session(
                        &state,
                        &vault_id,
                        &session.id,
                        session.account_id.as_deref(),
                        &user.email,
                        event,
                        now_ts,
                    )
                    .await?,
                );
                if let Some(participant_event) = participant_event.as_ref() {
                    pending_people_mutations.extend(
                        ingest_calendar_attendees_for_session(
                            &state,
                            &vault_id,
                            &session.id,
                            session.account_id.as_deref(),
                            &user.email,
                            participant_event,
                            now_ts,
                        )
                        .await?,
                    );
                }
            }
            continue;
        }

        let Some(meeting_class) = meeting_class else {
            continue;
        };

        let mut matched_account_id = existing_session
            .as_ref()
            .and_then(|session| session.account_id.clone())
            .filter(|value| !value.trim().is_empty());

        if matched_account_id.is_none()
            && matches!(
                meeting_class,
                MeetingClass::External | MeetingClass::Partner
            )
        {
            for domain in collect_non_owner_attendee_domains(
                event,
                &user.email,
                &config.internal_domains,
                &config.ignored_domains,
            ) {
                let (account_id, created_account) =
                    get_or_create_account_for_domain(&state, &user, &vault_id, &domain, now_ts)
                        .await?;
                if let Some(account) = created_account {
                    accounts_to_broadcast.insert(account.id.clone(), account);
                }
                matched_account_id = Some(account_id);
                break;
            }
        }

        let metadata = serde_json::json!({
            "startTime": event.start,
            "endTime": event.end,
            "calendarEventId": event.id,
            "calendarEventSummary": event.summary,
            "source": "server-calendar-sync"
        })
        .to_string();

        let session_id = existing_session
            .as_ref()
            .map(|session| session.id.clone())
            .unwrap_or_else(|| {
                stable_calendar_id("cal_sess_", &[&vault_id, &user.email, &event.id])
            });
        let created_at = parse_calendar_timestamp_seconds(&event.start).unwrap_or(now_ts);

        if let Err(error) = state
            .db
            .upsert_session(
                &user.email,
                &session_id,
                matched_account_id.as_deref(),
                Some(&vault_id),
                Some(&event.summary),
                None,
                created_at,
                None,
                None,
                Some(&metadata),
                Some(&event.id),
                Some(session_status.as_str()),
                Some(&event.summary),
                Some(&event.start),
                Some(&event.end),
                Some(meeting_class.as_str()),
                now_ts,
            )
            .await
        {
            warn!(
                email = %user.email,
                vault_id = %vault_id,
                event_id = %event.id,
                session_id = %session_id,
                matched_account_id = ?matched_account_id,
                meeting_class = %meeting_class.as_str(),
                status = %session_status,
                error = %error,
                "Calendar session upsert failed"
            );
            return Err(db_error(format!(
                "calendar session upsert failed for event {} as session {}: {}",
                event.id, session_id, error
            )));
        }
        materialized_session_count += 1;

        if let Some(account_id) = matched_account_id.as_deref() {
            if let Some(updated) = state
                .db
                .link_session_to_account_for_owner(&user.email, &session_id, account_id, now_ts)
                .await
                .map_err(db_error)?
            {
                created_or_updated_sessions.push(updated);
                changed_session_count += 1;
            }
            if let Some(updated_account) = seed_account_assignees_from_attendees(
                &state,
                &user,
                account_id,
                event,
                &vault_member_emails,
                now_ts,
            )
            .await?
            {
                accounts_to_broadcast.insert(updated_account.id.clone(), updated_account);
            }
        }

        if let Some(updated) = state
            .db
            .sync_session_calendar_event_for_owner(
                &user.email,
                &session_id,
                &event.summary,
                &event.start,
                &event.end,
                Some(session_status.as_str()),
                Some(meeting_class.as_str()),
                now_ts,
            )
            .await
            .map_err(db_error)?
        {
            created_or_updated_sessions.push(updated);
            changed_session_count += 1;
        } else if existing_session.is_none() {
            if let Some(session) = state
                .db
                .get_session_by_id_for_owner(&user.email, &session_id)
                .await
                .map_err(db_error)?
            {
                created_or_updated_sessions.push(session);
                changed_session_count += 1;
            }
        }

        pending_people_mutations.extend(
            ingest_calendar_attendees_for_session(
                &state,
                &vault_id,
                &session_id,
                matched_account_id.as_deref(),
                &user.email,
                event,
                now_ts,
            )
            .await?,
        );
        if let Some(participant_event) = participant_event.as_ref() {
            pending_people_mutations.extend(
                ingest_calendar_attendees_for_session(
                    &state,
                    &vault_id,
                    &session_id,
                    matched_account_id.as_deref(),
                    &user.email,
                    participant_event,
                    now_ts,
                )
                .await?,
            );
        }
    }

    let linked_sessions = state
        .db
        .list_future_linked_calendar_sessions_for_owner(&user.email, &vault_id, now_ts)
        .await
        .map_err(db_error)?;
    for session in linked_sessions {
        let Some(event_id) = session.calendar_event_id.as_deref() else {
            continue;
        };
        if seen_event_ids.contains(event_id) {
            continue;
        }
        match fetch_calendar_event(&state, &headers, event_id).await {
            Ok(None) => {
                if let Some(updated) = state
                    .db
                    .set_session_calendar_status_for_owner(
                        &user.email,
                        &session.id,
                        "deleted",
                        now_ts,
                    )
                    .await
                    .map_err(db_error)?
                {
                    created_or_updated_sessions.push(updated);
                    changed_session_count += 1;
                }
            }
            Ok(Some(event)) => {
                let participant_event =
                    fetch_calendar_participant_event_for_owner_status(&state, &headers, &event)
                        .await?;
                let status_event = participant_event.as_ref().unwrap_or(&event);
                let session_status = calendar_session_status_for_event(status_event, &user.email);
                if session_status == "cancelled" {
                    if let Some(updated) = state
                        .db
                        .set_session_calendar_status_for_owner(
                            &user.email,
                            &session.id,
                            session_status.as_str(),
                            now_ts,
                        )
                        .await
                        .map_err(db_error)?
                    {
                        created_or_updated_sessions.push(updated);
                        changed_session_count += 1;
                    }
                } else if let Some(updated) = state
                    .db
                    .sync_session_calendar_event_for_owner(
                        &user.email,
                        &session.id,
                        &event.summary,
                        &event.start,
                        &event.end,
                        Some(session_status.as_str()),
                        classify_calendar_event(
                            &event,
                            &user.email,
                            &config.internal_domains,
                            &config.partner_domains,
                            &config.ignored_domains,
                        )
                        .map(MeetingClass::as_str),
                        now_ts,
                    )
                    .await
                    .map_err(db_error)?
                {
                    created_or_updated_sessions.push(updated);
                    changed_session_count += 1;
                }
                pending_people_mutations.extend(
                    ingest_calendar_attendees_for_session(
                        &state,
                        &vault_id,
                        &session.id,
                        session.account_id.as_deref(),
                        &user.email,
                        &event,
                        now_ts,
                    )
                    .await?,
                );
                if let Some(participant_event) = participant_event.as_ref() {
                    pending_people_mutations.extend(
                        ingest_calendar_attendees_for_session(
                            &state,
                            &vault_id,
                            &session.id,
                            session.account_id.as_deref(),
                            &user.email,
                            participant_event,
                            now_ts,
                        )
                        .await?,
                    );
                }
                if let Some(account_id) = session.account_id.as_deref() {
                    if let Some(updated_account) = seed_account_assignees_from_attendees(
                        &state,
                        &user,
                        account_id,
                        &event,
                        &vault_member_emails,
                        now_ts,
                    )
                    .await?
                    {
                        accounts_to_broadcast.insert(updated_account.id.clone(), updated_account);
                    }
                }
            }
            Err(error) => {
                warn!(
                    event_id = %event_id,
                    error = %error.message,
                    "Skipping per-event calendar reconciliation after fetch failure"
                );
            }
        }
    }

    let mut broadcasted_session_ids = HashSet::<String>::new();
    for account in accounts_to_broadcast.into_values() {
        broadcast_account(&state, &user, &account).await?;
    }
    for session in created_or_updated_sessions {
        if broadcasted_session_ids.insert(session.id.clone()) {
            broadcast_session(&state, &user, &session).await?;
        }
    }
    broadcast_pending_calendar_people_mutations(&state, &user, pending_people_mutations).await?;

    let response = CalendarServerSyncResponse {
        changed_session_count,
        fetched_event_count,
        materialized_session_count,
    };
    info!(
        email = %user.email,
        vault_id = %vault_id,
        changed_session_count,
        fetched_event_count,
        materialized_session_count,
        "Finished server calendar sync"
    );
    store_calendar_sync_response(&cache_key, &response).await;
    Ok(response)
}

/// POST /api/auth/calendar/sync - Server-side authoritative calendar reconciliation
#[utoipa::path(
    post,
    path = "/calendar/sync",
    operation_id = "product_post_google_calendar_sync",
    summary = "Calendar sync",
    request_body = CalendarSyncRequest,
    responses((status = 200, description = "Success", body = CalendarServerSyncResponse))
)]
async fn calendar_sync(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(request): Json<CalendarSyncRequest>,
) -> Result<Json<CalendarServerSyncResponse>, AuthError> {
    let email = user.email.clone();
    match run_server_calendar_sync(state, user, headers, request).await {
        Ok(response) => Ok(Json(response)),
        Err(error) => {
            warn!(
                email = %email,
                error = %error.error,
                message = %error.message,
                "Server calendar sync failed"
            );
            Err(error)
        }
    }
}

/// POST /api/auth/calendar/auto-link - Alias for server-side calendar reconciliation
async fn calendar_auto_link(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(request): Json<CalendarSyncRequest>,
) -> Result<Json<CalendarServerSyncResponse>, AuthError> {
    let email = user.email.clone();
    match run_server_calendar_sync(state, user, headers, request).await {
        Ok(response) => Ok(Json(response)),
        Err(error) => {
            warn!(
                email = %email,
                error = %error.error,
                message = %error.message,
                "Server calendar auto-link failed"
            );
            Err(error)
        }
    }
}

/// POST /api/auth/calendar/refresh-linked - Refresh one linked event through the server
#[utoipa::path(
    post,
    path = "/calendar/refresh-linked",
    operation_id = "product_post_google_calendar_refresh_linked",
    summary = "Calendar refresh linked",
    request_body = CalendarRefreshLinkedRequest,
    responses((status = 200, description = "Success", body = CalendarEventRefreshResult))
)]
async fn calendar_refresh_linked(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(request): Json<CalendarRefreshLinkedRequest>,
) -> Result<Json<CalendarEventRefreshResult>, AuthError> {
    let session_id = request.session_id.trim();
    let event_id = request.event_id.trim();
    if session_id.is_empty() || event_id.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "sessionId and eventId are required".to_string(),
        });
    }

    let Some(session) = state
        .db
        .get_session_by_id_for_owner(&user.email, session_id)
        .await
        .map_err(db_error)?
    else {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "Session not found".to_string(),
        });
    };

    let event = fetch_calendar_event(&state, &headers, event_id).await?;
    let participant_event = match event.as_ref() {
        Some(event) => {
            fetch_calendar_participant_event_for_owner_status(&state, &headers, event).await?
        }
        None => None,
    };
    let now_ts = Utc::now().timestamp();
    let status = participant_event
        .as_ref()
        .or(event.as_ref())
        .map(|event| calendar_session_status_for_event(event, &user.email))
        .unwrap_or_else(|| "deleted".to_string());

    let updated_session = match event.as_ref() {
        None => state
            .db
            .set_session_calendar_status_for_owner(&user.email, session_id, "deleted", now_ts)
            .await
            .map_err(db_error)?,
        Some(_) if status == "cancelled" => state
            .db
            .set_session_calendar_status_for_owner(&user.email, session_id, status.as_str(), now_ts)
            .await
            .map_err(db_error)?,
        Some(event) => {
            let config = default_calendar_config_for_vault(
                &state,
                &user,
                session.vault_id.as_deref().unwrap_or_default(),
                CalendarMetricsConfigInput::default(),
            )
            .await;
            state
                .db
                .sync_session_calendar_event_for_owner(
                    &user.email,
                    session_id,
                    &event.summary,
                    &event.start,
                    &event.end,
                    Some(status.as_str()),
                    classify_calendar_event(
                        event,
                        &user.email,
                        &config.internal_domains,
                        &config.partner_domains,
                        &config.ignored_domains,
                    )
                    .map(MeetingClass::as_str),
                    now_ts,
                )
                .await
                .map_err(db_error)?
        }
    };

    if let Some(updated) = updated_session {
        broadcast_session(&state, &user, &updated).await?;
    }
    if let (Some(event), Some(vault_id)) = (event.as_ref(), session.vault_id.as_deref()) {
        if status != "cancelled" && status != "deleted" {
            let pending_people = ingest_calendar_attendees_for_session(
                &state,
                vault_id,
                session_id,
                session.account_id.as_deref(),
                &user.email,
                event,
                now_ts,
            )
            .await?;
            let mut pending_people = pending_people;
            if let Some(participant_event) = participant_event.as_ref() {
                pending_people.extend(
                    ingest_calendar_attendees_for_session(
                        &state,
                        vault_id,
                        session_id,
                        session.account_id.as_deref(),
                        &user.email,
                        participant_event,
                        now_ts,
                    )
                    .await?,
                );
            }
            broadcast_pending_calendar_people_mutations(&state, &user, pending_people).await?;
        }
    }

    Ok(Json(CalendarEventRefreshResult { status, event }))
}

/// POST /api/auth/calendar/watch - Register Google Calendar webhook watch channel
async fn register_calendar_watch(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
) -> Result<Json<CalendarWatchResponse>, AuthError> {
    let mut credentials = get_calendar_credentials_from_headers(&state, &headers).await?;

    let public_url =
        std::env::var("PUBLIC_URL").unwrap_or_else(|_| "http://localhost:3000".to_string());
    let webhook_url = format!(
        "{}/api/calendar/notifications",
        public_url.trim_end_matches('/'),
    );

    // Google Calendar push notifications require HTTPS webhook URLs.
    // In local dev (http://localhost), skip registration silently.
    if !webhook_url.starts_with("https://") {
        tracing::debug!(
            email = %user.email,
            webhook_url = %webhook_url,
            "Skipping calendar watch registration: webhook URL is not HTTPS"
        );
        return Ok(Json(CalendarWatchResponse {
            expiration_ms: None,
        }));
    }

    info!(
        email = %user.email,
        webhook_url = %webhook_url,
        "Registering Google Calendar watch channel (web auth route)"
    );

    let channel_id = uuid::Uuid::new_v4().to_string();
    let channel_token = user.email.to_lowercase();
    let payload = serde_json::json!({
        "id": channel_id.as_str(),
        "type": "web_hook",
        "address": webhook_url,
        "token": channel_token.as_str(),
        "params": {
            "ttl": "86400"
        }
    });

    let client = &*GOOGLE_API_CLIENT;
    let mut attempted_refresh = false;

    loop {
        let response = client
            .post("https://www.googleapis.com/calendar/v3/calendars/primary/events/watch")
            .bearer_auth(&credentials.access_token)
            .json(&payload)
            .send()
            .await
            .map_err(|error| AuthError {
                error: "token_validation_failed".to_string(),
                message: format!("Failed to register calendar watch: {}", error),
            })?;

        let status = response.status();
        let body = response.text().await.unwrap_or_default();

        if status.is_success() {
            let parsed = serde_json::from_str::<GoogleCalendarWatchResponse>(&body).unwrap_or(
                GoogleCalendarWatchResponse {
                    id: None,
                    resource_id: None,
                    expiration: None,
                },
            );
            let expiration_ms = parsed
                .expiration
                .and_then(|value| value.parse::<i64>().ok());
            let channel_expires_at = expiration_ms.map(|value| value / 1000);
            let persisted_channel_id = parsed.id.as_deref().unwrap_or(channel_id.as_str());

            if let Err(error) = state
                .db
                .upsert_calendar_sync_state_from_watch(
                    &user.email,
                    "google",
                    "primary",
                    persisted_channel_id,
                    parsed.resource_id.as_deref(),
                    Some(channel_token.as_str()),
                    channel_expires_at,
                    Utc::now().timestamp(),
                )
                .await
            {
                warn!(
                    email = %user.email,
                    channel_id = %persisted_channel_id,
                    error = %error,
                    "Failed to persist Google Calendar watch channel state"
                );
            }

            info!(
                email = %user.email,
                channel_id = %persisted_channel_id,
                resource_id = ?parsed.resource_id,
                expiration_ms = ?expiration_ms,
                "Registered Google Calendar watch channel"
            );

            return Ok(Json(CalendarWatchResponse { expiration_ms }));
        }

        if !attempted_refresh && is_google_token_invalid(status, &body) {
            if let (Some(session_token), Some(refresh_token_value)) = (
                credentials.session_token.clone(),
                credentials.refresh_token.clone(),
            ) {
                let (next_access_token, next_refresh_token) =
                    refresh_web_session_access_token(&state, &session_token, &refresh_token_value)
                        .await?;
                credentials.access_token = next_access_token;
                credentials.refresh_token = next_refresh_token.or(Some(refresh_token_value));
                attempted_refresh = true;
                continue;
            }
        }

        if status == reqwest::StatusCode::FORBIDDEN {
            warn!(
                email = %user.email,
                status = %status,
                "Calendar watch registration denied"
            );
            return Err(AuthError {
                error: "forbidden".to_string(),
                message: format!(
                    "Calendar watch registration denied. Ensure {} is granted and sign in again. Details: {}",
                    CALENDAR_READ_SCOPE, body
                ),
            });
        }

        warn!(
            email = %user.email,
            status = %status,
            body = %body,
            "Calendar watch registration failed"
        );

        return Err(AuthError {
            error: "calendar_watch_error".to_string(),
            message: format!("Calendar watch registration failed ({}): {}", status, body),
        });
    }
}

// ============================================================================
// Router
// ============================================================================

pub fn auth_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/login", get(login))
        .route("/callback", get(callback))
        .route("/me", get(me))
        .merge(background_email::router())
        .merge(product_router())
        .route("/logout", get(logout))
}

pub fn product_router() -> Router<Arc<AuthState>> {
    Router::from(public_api_router())
        .route("/calendar/auto-link", post(calendar_auto_link))
        .route("/calendar/watch", post(register_calendar_watch))
}

/// Public integration operations, excluding aliases and app watch maintenance.
pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new()
        .routes(routes!(calendar_upcoming))
        .routes(routes!(calendar_event_by_id))
        .routes(routes!(calendar_sync))
        .routes(routes!(calendar_refresh_linked))
        .routes(routes!(gmail_account_emails))
        .routes(routes!(gmail_account_email_page))
        .routes(routes!(gmail_account_email_inline_image))
}

#[cfg(test)]
mod tests {
    use super::{account_email_message, account_thread_messages};
    use axum::http::{HeaderMap, HeaderValue};
    use axum::response::IntoResponse;
    use base64::Engine;
    use ida_shared::calendar::{CalendarAttendee, CalendarEvent};
    use std::sync::{LazyLock, Mutex};

    use super::{
        address_matches_account_domain, calendar_session_status_for_event,
        collect_non_owner_attendee_domains, decode_gmail_body, encode_oauth_state,
        extract_session_token_from_cookies, gmail_search_query, html_text_without_quotes,
        is_calendar_scheduling_message, is_domain_denied_for_auto_account, message_body_preview,
        normalize_account_domains, normalize_ignored_domains, oauth_state_cookie,
        resolve_post_auth_redirect, sanitize_app_origin, sanitize_return_to,
        should_use_secure_cookie, strip_threaded_content, validate_oauth_state, GmailHeader,
        GmailMessage, GmailMessageBody, GmailMessageListResponse, GmailMessagePart,
    };

    static COOKIE_ENV_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    #[test]
    fn device_approval_redirect_stays_on_the_session_cookie_origin() {
        let path = "/api/v1/auth/device/approve?user_code=ABCDEF012345";
        let state = super::encode_oauth_state("csrf", Some(path), None);
        assert_eq!(
            super::resolve_post_auth_redirect("https://app.example.com", Some(&state)),
            path
        );
    }

    #[test]
    fn gmail_upstream_failures_are_not_reported_as_sign_in_failures() {
        let response = crate::auth::AuthError {
            error: "gmail_api_error".to_string(),
            message: "Gmail response unavailable".to_string(),
        }
        .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn gmail_empty_search_results_do_not_require_a_messages_field() {
        for body in [r#"{"resultSizeEstimate":0}"#, r#"{}"#, r#"{"messages":[]}"#] {
            let list: GmailMessageListResponse = serde_json::from_str(body).unwrap();
            assert!(list.messages.is_empty());
        }
    }

    #[test]
    fn gmail_message_list_accepts_metadata_and_message_ids() {
        let list: GmailMessageListResponse = serde_json::from_str(
            r#"{"messages":[{"id":"message-1","threadId":"thread-1"}],"resultSizeEstimate":1}"#,
        )
        .unwrap();
        assert_eq!(list.messages.len(), 1);
        assert_eq!(list.messages[0].id, "message-1");
    }

    fn calendar_event_with_status_and_attendees(
        status: Option<&str>,
        attendees: Vec<CalendarAttendee>,
    ) -> CalendarEvent {
        CalendarEvent {
            id: "event-1".to_string(),
            summary: "Customer sync".to_string(),
            status: status.map(str::to_string),
            recurring_event_id: None,
            start: "2026-06-05T10:00:00Z".to_string(),
            end: "2026-06-05T10:30:00Z".to_string(),
            html_link: "https://calendar.google.com/event?eid=event-1".to_string(),
            hangout_link: None,
            attendees,
            attendees_omitted: false,
        }
    }

    fn attendee(email: &str, response_status: &str, is_self: bool) -> CalendarAttendee {
        CalendarAttendee {
            email: email.to_string(),
            display_name: None,
            response_status: Some(response_status.to_string()),
            is_self,
        }
    }

    #[test]
    fn calendar_session_status_marks_owner_decline_as_declined() {
        let event = calendar_event_with_status_and_attendees(
            Some("confirmed"),
            vec![
                attendee("owner@example.com", "declined", true),
                attendee("customer@example.com", "accepted", false),
            ],
        );

        assert_eq!(
            calendar_session_status_for_event(&event, "owner@example.com"),
            "declined"
        );
    }

    #[test]
    fn calendar_session_status_marks_decline_with_omitted_attendees_as_declined() {
        let mut event = calendar_event_with_status_and_attendees(
            Some("confirmed"),
            vec![attendee("owner@example.com", "declined", true)],
        );
        event.attendees_omitted = true;

        assert_eq!(
            calendar_session_status_for_event(&event, "owner@example.com"),
            "declined"
        );
    }

    #[test]
    fn calendar_session_status_preserves_accepted_confirmed_event() {
        let event = calendar_event_with_status_and_attendees(
            Some("confirmed"),
            vec![
                attendee("owner@example.com", "accepted", true),
                attendee("customer@example.com", "accepted", false),
            ],
        );

        assert_eq!(
            calendar_session_status_for_event(&event, "owner@example.com"),
            "confirmed"
        );
    }

    #[test]
    fn calendar_session_status_normalizes_google_cancelled_event() {
        let event = calendar_event_with_status_and_attendees(
            Some("canceled"),
            vec![attendee("owner@example.com", "accepted", true)],
        );

        assert_eq!(
            calendar_session_status_for_event(&event, "owner@example.com"),
            "cancelled"
        );
    }

    #[test]
    fn resource_calendar_google_domain_is_ignored_by_default() {
        let ignored_domains = normalize_ignored_domains(&[]);
        assert!(ignored_domains.contains(&"resource.calendar.google.com".to_string()));
        assert!(is_domain_denied_for_auto_account(
            "resource.calendar.google.com"
        ));

        let event = calendar_event_with_status_and_attendees(
            Some("confirmed"),
            vec![
                attendee("owner@example.com", "accepted", true),
                attendee(
                    "conference-room@resource.calendar.google.com",
                    "accepted",
                    false,
                ),
            ],
        );

        assert!(
            collect_non_owner_attendee_domains(&event, "owner@example.com", &[], &[]).is_empty()
        );
    }

    #[test]
    fn internal_domains_are_never_candidates_for_auto_account_creation() {
        let event = calendar_event_with_status_and_attendees(
            Some("confirmed"),
            vec![
                attendee("owner@example.com", "accepted", true),
                attendee("coworker@internal.example.com", "accepted", false),
                attendee("customer@customer.com", "accepted", false),
            ],
        );

        assert_eq!(
            collect_non_owner_attendee_domains(
                &event,
                "owner@example.com",
                &["example.com".to_string()],
                &[],
            ),
            vec!["customer.com".to_string()]
        );
    }

    #[test]
    fn sanitize_return_to_accepts_local_paths() {
        assert_eq!(
            sanitize_return_to(Some("/vault-a/sessions/abc?x=1")),
            Some("/vault-a/sessions/abc?x=1".to_string())
        );
    }

    #[test]
    fn sanitize_return_to_rejects_external_targets() {
        assert_eq!(sanitize_return_to(Some("https://evil.com")), None);
        assert_eq!(sanitize_return_to(Some("//evil.com")), None);
    }

    #[test]
    fn resolve_post_auth_redirect_uses_state_return_path() {
        let state = encode_oauth_state("csrf-token", Some("/vault/sessions/123"), None);
        let redirect = resolve_post_auth_redirect("https://app.example.org", Some(state.as_str()));
        assert_eq!(redirect, "https://app.example.org/vault/sessions/123");
    }

    #[test]
    fn resolve_post_auth_redirect_falls_back_to_base_url() {
        let redirect = resolve_post_auth_redirect("https://app.example.org", Some("plain-csrf"));
        assert_eq!(redirect, "https://app.example.org");
    }

    #[test]
    fn sanitize_app_origin_allows_localhost_only() {
        assert_eq!(
            sanitize_app_origin(Some("http://localhost:5173")),
            Some("http://localhost:5173".to_string())
        );
        assert_eq!(
            sanitize_app_origin(Some("https://app.staging.example.org")),
            None
        );
    }

    #[test]
    fn resolve_post_auth_redirect_prefers_localhost_origin_from_state() {
        let state = encode_oauth_state(
            "csrf-token",
            Some("/vault/sessions/123"),
            Some("http://localhost:5173"),
        );
        let redirect =
            resolve_post_auth_redirect("https://app.staging.example.org", Some(state.as_str()));
        assert_eq!(redirect, "http://localhost:5173/vault/sessions/123");
    }

    #[test]
    fn secure_cookie_disabled_for_http_localhost_by_default() {
        let _guard = COOKIE_ENV_LOCK.lock().expect("cookie env lock");
        std::env::remove_var("COOKIE_SECURE");
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("localhost:3000"));
        assert!(!should_use_secure_cookie(Some(&headers)));
    }

    #[test]
    fn secure_cookie_can_be_forced_with_env_override() {
        let _guard = COOKIE_ENV_LOCK.lock().expect("cookie env lock");
        std::env::set_var("COOKIE_SECURE", "true");
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("localhost:3000"));
        assert!(should_use_secure_cookie(Some(&headers)));
        std::env::remove_var("COOKIE_SECURE");
    }

    #[test]
    fn gmail_domain_normalization_matches_account_domain_rules() {
        let domains = normalize_account_domains(Some(
            "https://www.Example.com/path; sub.customer.io\nexample.com",
        ));
        assert_eq!(domains, vec!["example.com", "sub.customer.io"]);
        assert!(address_matches_account_domain(
            "person@sales.example.com",
            &domains
        ));
        assert!(!address_matches_account_domain(
            "person@notexample.com",
            &domains
        ));
        assert_eq!(
            gmail_search_query(&domains),
"{from:(@example.com) to:(@example.com) cc:(@example.com) from:(@sub.customer.io) to:(@sub.customer.io) cc:(@sub.customer.io)} -in:drafts"
        );
    }

    #[test]
    fn gmail_linked_people_match_exact_addresses_in_both_directions() {
        let matchers = vec![
            "customer.test".to_string(),
            "advisor@consultancy.test".to_string(),
        ];
        assert!(super::address_matches_account_email(
            "ADVISOR@consultancy.test",
            &matchers
        ));
        for unrelated in [
            "other@consultancy.test",
            "advisor@sub.consultancy.test",
            "advisor@notconsultancy.test",
        ] {
            assert!(!super::address_matches_account_email(unrelated, &matchers));
        }
        let query = gmail_search_query(&matchers);
        assert!(query.contains("from:(\"advisor@consultancy.test\")"));
        assert!(query.contains("to:(\"advisor@consultancy.test\")"));
        assert!(query.contains("cc:(\"advisor@consultancy.test\")"));
        assert!(!query.contains("@consultancy.test)"));
        // Contacts also work on accounts without a domain.
        let contacts = vec!["advisor@consultancy.test".to_string()];
        for header in ["From", "To", "Cc"] {
            let message: GmailMessage = serde_json::from_value(serde_json::json!({
                "id": "aa", "threadId": "bb", "internalDate": "1000",
                "payload": {"headers": [{"name": header, "value": "Advisor <ADVISOR@consultancy.test>"}]}
            })).unwrap();
            let result =
                account_thread_messages(vec![message], "Rep+Sales@ida.test", &contacts).unwrap();
            assert_eq!(
                result[0].gmail_url,
                "https://mail.google.com/mail/?authuser=rep%2Bsales%40ida.test#all/aa"
            );
            assert_eq!(
                result[0].direction,
                if header == "From" {
                    "incoming"
                } else {
                    "outgoing"
                }
            );
        }
        let unrelated: GmailMessage = serde_json::from_value(serde_json::json!({
            "id": "aa", "threadId": "bb", "internalDate": "1000",
            "payload": {"headers": [{"name": "From", "value": "other@consultancy.test"}]}
        }))
        .unwrap();
        assert!(account_thread_messages(vec![unrelated], "rep@ida.test", &contacts).is_err());
    }

    #[test]
    fn gmail_calendar_scheduling_messages_are_suppressed() {
        let message = GmailMessage {
            id: "calendar-message".to_string(),
            thread_id: "calendar-thread".to_string(),
            internal_date: "0".to_string(),
            label_ids: vec![],
            snippet: "Invitation: Customer sync".to_string(),
            payload: GmailMessagePart {
                mime_type: "multipart/alternative".to_string(),
                parts: vec![GmailMessagePart {
                    mime_type: "text/calendar".to_string(),
                    headers: vec![GmailHeader {
                        name: "Content-Type".to_string(),
                        value: "text/calendar; charset=UTF-8; method=REQUEST".to_string(),
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            },
        };

        assert!(is_calendar_scheduling_message(&message));
    }

    #[test]
    fn gmail_calendar_html_without_scheduling_mime_is_filtered_in_live_and_background_sync() {
        let invite = r#"
            <div>Join with Google Meet – You have been invited by Alex to attend an event named Customer sync.</div>
            <table><tr><td>
                <table><tr><td>This event has been updated</td></tr>
                <tr><td><h2>When</h2><div>Tuesday, 12pm – 12:30pm</div></td></tr>
                <tr><td><h2>Guests</h2><div>Alex</div></td></tr></table>
            </td></tr></table>
            <p>Sent by <a href="https://calendar.google.com">Google Calendar</a></p>"#;
        let message = |id: &str, mime_type: &str, body: &str| -> GmailMessage {
            serde_json::from_value(serde_json::json!({
                "id": id, "threadId": "thread", "internalDate": "1000",
                "payload": {
                    "mimeType": mime_type,
                    "headers": [{"name": "From", "value": "Alex <alex@customer.test>"}],
                    "body": {"data": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(body)}
                }
            }))
            .unwrap()
        };
        let domains = vec!["customer.test".to_string()];
        let invite_message = message("invite", "text/html", invite);
        let update = message(
            "update",
            "text/plain",
            "This event has been updated\nChanged: time\n\nSent by Google Calendar",
        );
        let reply = message(
            "reply",
            "text/html",
            &format!("<p>Can we move the call?</p>{invite}"),
        );
        let messages = vec![invite_message, update, reply];
        for result in [
            account_thread_messages(messages.clone(), "rep@ida.test", &domains),
            super::account_thread_messages_for_capture(messages, "rep@ida.test", &domains),
        ] {
            let visible = result.unwrap();
            assert_eq!(visible.len(), 1);
            assert_eq!(visible[0].id, "reply");
        }
    }

    #[test]
    fn saved_google_calendar_notification_matches_flattened_markdown_and_truncated_preview() {
        let opening = "Join with Google Meet – You have been invited by Alex to attend an event named Customer sync.";
        let body = format!(
            "{opening}\n| | | --- | This event has been updated Changed: time | | ## When | CHANGED | Tuesday, noon | | ## Guests | Alex |"
        );
        let mut saved: super::AccountEmailPreview = serde_json::from_value(serde_json::json!({
            "id": "a", "thread_id": "b", "direction": "incoming",
            "subject": "Updated invitation: Customer sync",
            "from_email": "alex@customer.test", "to_emails": [], "cc_emails": [],
            "sent_at": 1, "gmail_url": "", "attachments": [], "inline_images": [],
            "body_preview": opening, "body_markdown": body
        }))
        .unwrap();
        assert!(saved.is_google_calendar_notification());

        saved.body_markdown = None;
        saved.body_preview = format!("{opening}\n\nWhen\nCHANGED\nTuesday, noon\n\nGuests\nAlex…");
        assert!(saved.is_google_calendar_notification());

        saved.body_preview = format!(
            "Can we move the call? Join with Google Meet on Tuesday.\n\n{opening}\n\nWhen\nGuests"
        );
        assert!(!saved.is_google_calendar_notification());
    }

    #[test]
    fn gmail_regular_messages_with_calendar_files_are_not_suppressed() {
        let message = GmailMessage {
            id: "calendar-attachment".to_string(),
            label_ids: vec![],
            thread_id: "calendar-attachment-thread".to_string(),
            internal_date: "0".to_string(),
            snippet: "Conference schedule attached".to_string(),
            payload: GmailMessagePart {
                mime_type: "multipart/mixed".to_string(),
                parts: vec![GmailMessagePart {
                    mime_type: "text/calendar".to_string(),
                    body: GmailMessageBody {
                        data: base64::engine::general_purpose::URL_SAFE_NO_PAD
                            .encode("BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR"),
                        ..Default::default()
                    },
                    ..Default::default()
                }],
                ..Default::default()
            },
        };

        assert!(!is_calendar_scheduling_message(&message));
    }

    #[test]
    fn gmail_base64url_decoder_accepts_padded_and_unpadded_payloads() {
        let padded = base64::engine::general_purpose::URL_SAFE.encode("hello ✓");
        let unpadded = padded.trim_end_matches('=');
        assert_eq!(decode_gmail_body(&padded).as_deref(), Some("hello ✓"));
        assert_eq!(decode_gmail_body(unpadded).as_deref(), Some("hello ✓"));
    }

    #[test]
    fn gmail_multipart_keeps_html_markdown_alongside_plain_text() {
        let message: GmailMessage = serde_json::from_value(serde_json::json!({
            "id": "aa", "threadId": "bb",
            "payload": {
                "mimeType": "multipart/alternative",
                "parts": [
                    { "mimeType": "text/plain", "body": { "data": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("Please read the proposal.") } },
                    { "mimeType": "text/html", "body": { "data": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"<p>Please read <a href="https://docs.test/proposal"><i>the proposal</i></a>.</p><div class="gmail_quote">Old message</div>"#) } }
                ]
            }
        })).unwrap();
        let full = account_email_message(&message, "rep@ida.test", &[], true);
        assert_eq!(full.body_text.as_deref(), Some("Please read the proposal."));
        assert_eq!(
            full.body_markdown.as_deref(),
            Some("Please read [*the proposal*](<https://docs.test/proposal>).")
        );
        assert!(account_email_message(&message, "rep@ida.test", &[], false)
            .body_markdown
            .is_none());
        let legacy = serde_json::to_value(&full).unwrap();
        let mut legacy = legacy.as_object().unwrap().clone();
        legacy.remove("body_markdown");
        let decoded: super::AccountEmailPreview = serde_json::from_value(legacy.into()).unwrap();
        assert!(decoded.body_markdown.is_none());
    }

    #[test]
    fn gmail_plain_text_strips_reply_and_forwarded_history() {
        let reply =
            "Thanks — Tuesday works.\n\nOn Mon, Jul 27, 2026 at 9:00 AM Rep wrote:\n> Old question";
        assert_eq!(strip_threaded_content(reply), "Thanks — Tuesday works.");

        let outlook = "Here is the approval.\n\nFrom: Rep <rep@ida.test>\nSent: Monday\nTo: Buyer\nSubject: Re: Approval\nOld content";
        assert_eq!(strip_threaded_content(outlook), "Here is the approval.");

        let apple_mail = "Hi Anthony,\n\nHere is what we have in Airbyte atm.\n\nThanks,\n\n-alan\n\nFrom: Anthony Garrett <anthony@ida.test>\nDate: Friday, September 11, 2026 at 11:51 AM\nTo: Alan Rodriguez <alan@customer.test>\nCc: Rep <rep@ida.test>\nSubject: Re: Introduction\nWould you mind inviting Julia?";
        assert_eq!(
            strip_threaded_content(apple_mail),
            "Hi Anthony,\n\nHere is what we have in Airbyte atm.\n\nThanks,\n\n-alan"
        );
    }

    #[test]
    fn gmail_html_text_omits_quote_containers() {
        let html = r#"
            <div>Current answer</div>
            <div class="gmail_quote">Old answer</div>
            <blockquote>Older answer</blockquote>
            <div id="divRplyFwdMsg">Outlook history</div>
        "#;
        assert_eq!(html_text_without_quotes(html), "Current answer");
    }

    #[test]
    fn gmail_html_text_keeps_inline_meaning_and_links_but_hides_decoration() {
        let html = r#"<p>Can you <strong>confirm</strong> the <q>annual price</q>?</p><p>Please read <a href="https://docs.test/contract?version=2">the <b>contract</b></a>.</p><div class="gmail_signature">Alex<br>Director<a href="https://track.test/?utm=1">Our website</a></div><div class="email-footer">Unsubscribe</div>"#;
        let clean = html_text_without_quotes(html);
        assert!(clean.starts_with("Can you confirm the annual price?"));
        assert!(clean.contains("Please read the contract (https://docs.test/contract?version=2)."));
        assert!(!clean.contains("Director"));
        assert!(!clean.contains("track.test"));
        assert!(!clean.contains("Unsubscribe"));
        let original = super::html_email_text(html, false);
        assert!(original.contains("Director"));
        assert!(original.contains("Unsubscribe"));
    }

    #[test]
    fn gmail_pasted_cid_images_are_exposed_without_remote_tracking_images() {
        let message: GmailMessage = serde_json::from_value(serde_json::json!({
            "id": "aa",
            "threadId": "bb",
            "payload": {
                "mimeType": "multipart/related",
                "parts": [
                    {
                        "mimeType": "text/html",
                        "body": {"data": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                            "<p>Architecture:</p><img src=\"cid:diagram-1\" alt=\"Architecture diagram\"><img src=\"https://tracking.test/pixel.gif\">"
                        )}
                    },
                    {
                        "filename": "diagram.png",
                        "mimeType": "image/png",
                        "headers": [{"name": "Content-ID", "value": "<diagram-1>"}],
                        "body": {"attachmentId": "attachment_1"}
                    }
                ]
            }
        }))
        .unwrap();
        let result = account_email_message(&message, "rep@ida.test", &[], true);
        assert_eq!(result.inline_images.len(), 1);
        assert_eq!(result.inline_images[0].attachment_id, "attachment_1");
        assert_eq!(result.inline_images[0].file_name, "diagram.png");
        assert_eq!(result.inline_images[0].alt_text, "Architecture diagram");
    }

    #[test]
    fn gmail_signature_and_small_brand_images_are_not_exposed() {
        let html = r#"
            <p>Here is the requested architecture.</p>
            <img src="cid:diagram" width="900" height="600" alt="Architecture diagram">
            <img src="cid:small-diagram" width="80" height="80" alt="Architecture diagram thumbnail">
            <div id="Signature">
                <img src="cid:portrait" width="600" height="600" alt="Alex">
            </div>
            <img src="cid:brand-logo" style="width: 180px; height: 48px" alt="Acme logo">
            <a href="https://linkedin.com/company/acme">
                <img src="cid:social" width="24" height="24" alt="LinkedIn">
            </a>
        "#;

        assert_eq!(
            super::html_inline_image_references(html),
            vec![
                ("diagram".to_string(), "Architecture diagram".to_string()),
                (
                    "small-diagram".to_string(),
                    "Architecture diagram thumbnail".to_string(),
                ),
            ]
        );
    }

    #[test]
    fn gmail_inline_image_uses_stable_content_id_when_attachment_ids_rotate() {
        let image = |attachment_id: &str, content_id: &str| super::AccountEmailInlineImage {
            attachment_id: attachment_id.to_string(),
            content_id: content_id.to_string(),
            file_name: "image.png".to_string(),
            content_type: "image/png".to_string(),
            alt_text: "image.png".to_string(),
        };
        let current = vec![
            image("fresh-first", "first-image"),
            image("fresh-airbyte", "airbyte-screenshot"),
        ];

        let selected = super::requested_inline_image(
            current,
            "stale-attachment-id",
            Some("airbyte-screenshot"),
        )
        .expect("stable content ID should resolve the refreshed attachment");
        assert_eq!(selected.attachment_id, "fresh-airbyte");

        let legacy = super::requested_inline_image(
            vec![image("new-single-id", "single-image")],
            "old-single-id",
            None,
        )
        .expect("an older client may safely select the only inline image");
        assert_eq!(legacy.attachment_id, "new-single-id");

        assert!(super::requested_inline_image(
            vec![
                image("fresh-first", "first-image"),
                image("fresh-second", "second-image"),
            ],
            "stale-attachment-id",
            None,
        )
        .is_none());
    }

    #[test]
    fn gmail_pasted_image_uses_html_boundary_instead_of_flattened_plain_history() {
        let encode =
            |value: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.as_bytes());
        let current = "Hi Anthony,\nHere is what we have in Airbyte atm.\nThanks,\n-alan";
        let stale_history = "* Would you mind inviting Julia to the meeting on Tuesday?\n* Derek - would you mind filling out this Oracle Questionnaire?";
        let message = GmailMessage {
            id: "alan-message".to_string(),
            label_ids: vec![],
            thread_id: "airbyte-thread".to_string(),
            internal_date: "0".to_string(),
            snippet: current.to_string(),
            payload: GmailMessagePart {
                mime_type: "multipart/related".to_string(),
                parts: vec![
                    GmailMessagePart {
                        mime_type: "multipart/alternative".to_string(),
                        parts: vec![
                            GmailMessagePart {
                                mime_type: "text/plain".to_string(),
                                body: GmailMessageBody {
                                    data: encode(&format!("{current}\n\n{stale_history}")),
                                    ..Default::default()
                                },
                                ..Default::default()
                            },
                            GmailMessagePart {
                                mime_type: "text/html".to_string(),
                                body: GmailMessageBody {
                                    data: encode(&format!(
                                        "<div>Hi Anthony,</div><div>Here is what we have in Airbyte atm.</div><div>Thanks,<br><br>-alan</div><img src=\"cid:airbyte-shot\" alt=\"Airbyte connections\"><div class=\"gmail_quote\">{stale_history}</div>"
                                    )),
                                    ..Default::default()
                                },
                                ..Default::default()
                            },
                        ],
                        ..Default::default()
                    },
                    GmailMessagePart {
                        filename: "airbyte-connections.png".to_string(),
                        mime_type: "image/png".to_string(),
                        headers: vec![GmailHeader {
                            name: "Content-ID".to_string(),
                            value: "<airbyte-shot>".to_string(),
                        }],
                        body: GmailMessageBody {
                            attachment_id: "airbyte-attachment".to_string(),
                            ..Default::default()
                        },
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        };

        let result = account_email_message(&message, "rep@ida.test", &[], true);
        let body = result.body_text.as_deref().unwrap_or_default();
        assert!(body.contains("Here is what we have in Airbyte atm."));
        assert!(body.contains("-alan"));
        assert!(!body.contains("Would you mind inviting Julia"));
        assert!(!body.contains("Oracle Questionnaire"));
        assert_eq!(result.inline_images.len(), 1);
        assert_eq!(result.inline_images[0].attachment_id, "airbyte-attachment");
    }

    #[test]
    fn gmail_thread_pages_preserve_empty_results_and_pagination() {
        let empty: super::GmailThreadListResponse =
            serde_json::from_str(r#"{"resultSizeEstimate":0}"#).unwrap();
        assert!(empty.threads.is_empty());
        assert!(empty.next_page_token.is_none());
        let page: super::GmailThreadListResponse = serde_json::from_str(
            r#"{"threads":[{"id":"aa","snippet":"Preview"}],"nextPageToken":"next"}"#,
        )
        .unwrap();
        assert_eq!(page.threads[0].id, "aa");
        assert_eq!(page.next_page_token.as_deref(), Some("next"));
    }

    #[test]
    fn gmail_full_thread_preserves_long_bodies_and_original_quotes() {
        let body = format!(
            "{}\n\nOn yesterday wrote:\n> Purchase requirement",
            "Full message. ".repeat(600)
        );
        let message: GmailMessage = serde_json::from_value(serde_json::json!({
            "id": "aa", "threadId": "bb", "internalDate": "1000",
            "payload": { "mimeType": "text/plain",
                "headers": [{"name":"From","value":"Rep <rep@ida.test>"}, {"name":"Cc","value":"buyer@customer.test"}],
                "body": {"data": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&body)}
            }
        })).unwrap();
        let result = account_thread_messages(
            vec![message],
            "rep@ida.test",
            &["customer.test".to_string()],
        )
        .unwrap();
        assert!(result[0].body_text.as_ref().unwrap().len() > 4000);
        assert!(result[0].body_preview.chars().count() <= 1201);
        assert_eq!(result[0].original_text.as_deref(), Some(body.as_str()));
        assert_eq!(result[0].cc_emails, vec!["buyer@customer.test"]);
    }

    #[test]
    fn gmail_thread_requires_account_match_and_hides_unsent_or_deleted_messages() {
        let make = |id: &str, from: &str, labels: Vec<&str>| -> GmailMessage {
            serde_json::from_value(serde_json::json!({
                "id": id, "threadId": "aa", "internalDate": "1000", "labelIds": labels,
                "payload": {"headers": [{"name":"From","value":from}]}
            }))
            .unwrap()
        };
        let domains = vec!["customer.test".to_string()];
        assert!(account_thread_messages(
            vec![make("a", "buyer@notcustomer.test", vec![])],
            "rep@ida.test",
            &domains
        )
        .is_err());
        assert!(account_thread_messages(
            vec![make("a", "buyer@customer.test", vec!["TRASH"])],
            "rep@ida.test",
            &domains
        )
        .is_err());
        let result = account_thread_messages(
            vec![
                make("a", "buyer@customer.test", vec![]),
                make("b", "coworker@ida.test", vec![]),
                make("c", "rep@ida.test", vec!["DRAFT"]),
                make("d", "buyer@customer.test", vec!["SPAM"]),
            ],
            "rep@ida.test",
            &domains,
        )
        .unwrap();
        assert_eq!(
            result
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        assert_eq!(result[1].from_email, "coworker@ida.test");
    }

    #[test]
    fn gmail_text_attachments_are_not_mistaken_for_body_and_html_original_is_text_only() {
        let message: GmailMessage = serde_json::from_value(serde_json::json!({
            "id": "aa", "threadId": "bb",
            "payload": {"parts": [
                {"filename":"terms.txt", "mimeType":"text/plain", "body":{"data":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("attachment only")}},
                {"mimeType":"text/html", "body":{"data":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("<p>Actual body</p><script>tracking()</script><blockquote>Prior reply</blockquote>")}}
            ]}
        })).unwrap();
        let result = account_email_message(&message, "rep@ida.test", &[], true);
        assert_eq!(result.body_text.as_deref(), Some("Actual body"));
        assert!(result.original_text.unwrap().contains("Prior reply"));
        assert_eq!(result.attachments, vec!["terms.txt"]);
        assert_eq!(result.body_preview, "Actual body");
    }

    #[test]
    fn gmail_message_body_prefers_plain_text_and_caps_to_new_content() {
        let encode =
            |value: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.as_bytes());
        let message = GmailMessage {
            id: "message-1".to_string(),
            label_ids: vec![],
            thread_id: "thread-1".to_string(),
            internal_date: "0".to_string(),
            snippet: "snippet".to_string(),
            payload: GmailMessagePart {
                mime_type: "multipart/alternative".to_string(),
                parts: vec![
                    GmailMessagePart {
                        mime_type: "text/html".to_string(),
                        body: GmailMessageBody {
                            data: encode("<div>HTML fallback</div>"),
                            ..Default::default()
                        },
                        ..Default::default()
                    },
                    GmailMessagePart {
                        mime_type: "text/plain".to_string(),
                        body: GmailMessageBody {
                            data: encode("Plain answer\n\nOn yesterday wrote:\n> history"),
                            ..Default::default()
                        },
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        };

        assert_eq!(message_body_preview(&message), "Plain answer");
    }

    #[test]
    fn oauth_state_must_match_http_only_cookie() {
        let state = encode_oauth_state("csrf-token", Some("/vault"), None);
        let mut headers = HeaderMap::new();
        headers.insert(
            "cookie",
            HeaderValue::from_static("other=value; ida_oauth_state=csrf-token"),
        );
        assert!(validate_oauth_state(&headers, Some(&state)).is_ok());

        headers.insert(
            "cookie",
            HeaderValue::from_static("ida_oauth_state=different-token"),
        );
        assert!(validate_oauth_state(&headers, Some(&state)).is_err());
        assert!(validate_oauth_state(&HeaderMap::new(), Some(&state)).is_err());
    }

    #[test]
    fn oauth_state_cookie_is_scoped_and_secure() {
        let cookie = oauth_state_cookie("csrf-token", true);
        assert!(cookie.contains("Path=/api/auth/callback"));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Lax"));
        assert!(cookie.contains("Max-Age=600"));
        assert!(cookie.contains("Secure"));
    }

    #[test]
    fn session_cookie_extraction_ignores_similar_names() {
        assert_eq!(
            extract_session_token_from_cookies("ida_session_backup=bad; ida_session=good"),
            Some("good".to_string())
        );
    }
}
