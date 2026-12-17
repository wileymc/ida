//! Opt-in, server-side Gong transcript ingestion.
//!
//! Single-session imports require an exact calendar-event match. Manual account
//! imports instead discover calls by participant email domain, create
//! deterministic Ida sessions when needed, and fetch transcripts only for the
//! matched Gong call IDs.

use aes_gcm::{
    aead::{rand_core::RngCore, Aead, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
    routing::get,
    Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use futures_util::{stream, StreamExt, TryStreamExt};
use once_cell::sync::Lazy;
use reqwest::StatusCode as ReqwestStatusCode;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tracing::{info, warn};
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::auth::{AuthState, AuthenticatedUser};

const SEARCH_PADDING_HOURS: i64 = 3;
const MAX_SEARCH_WINDOW_HOURS: i64 = 24;
const MAX_PAGES: usize = 100;
const GONG_OAUTH_AUTHORIZE_URL: &str = "https://app.gong.io/oauth2/authorize";
const GONG_OAUTH_TOKEN_URL: &str = "https://app.gong.io/oauth2/generate-customer-token";
const GONG_OAUTH_SCOPES: &str = "api:calls:read:extensive api:calls:read:transcript";
const OAUTH_STATE_TTL_MINUTES: i64 = 10;
const OAUTH_REFRESH_SKEW_SECONDS: i64 = 300;
const GONG_DURATION_SOURCE: &str = "gong";
const ACCOUNT_IMPORT_DEFAULT_LOOKBACK_DAYS: i64 = 90;
const ACCOUNT_IMPORT_MAX_LOOKBACK_DAYS: i64 = 90;
const TRANSCRIPT_CALL_ID_BATCH_SIZE: usize = 100;
const ACCOUNT_DISCOVERY_WINDOW_DAYS: i64 = 7;
const ACCOUNT_DISCOVERY_MAX_IN_FLIGHT: usize = 4;
const ACCOUNT_DISCOVERY_TIMEOUT_SECONDS: u64 = 240;
const ACCOUNT_DISCOVERY_CACHE_TTL_SECONDS: u64 = 10 * 60;
// Recheck recent calls for delayed Gong processing, without rescanning all
// history every ten minutes. Historical edits/backfills appear within a day;
// force_refresh bypasses both caches immediately.
const ACCOUNT_DISCOVERY_HISTORY_TTL_SECONDS: i64 = 24 * 60 * 60;
const ACCOUNT_DISCOVERY_RECENT_DAYS: i64 = 2;
const ACCOUNT_TRANSCRIPT_TIMEOUT_SECONDS: u64 = 75;

static GONG_REQUEST_CLOCK: Lazy<Mutex<Instant>> =
    Lazy::new(|| Mutex::new(Instant::now() - Duration::from_secs(1)));
static GONG_OAUTH_REFRESH_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));
static ACCOUNT_DISCOVERY_CACHE: Lazy<Mutex<HashMap<String, CachedAccountCalls>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static ACCOUNT_DISCOVERY_LOCKS: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Debug)]
struct IntegrationError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl IntegrationError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_request",
            message: message.into(),
        }
    }

    fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "forbidden",
            message: message.into(),
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: message.into(),
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "gong_unavailable",
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: message.into(),
        }
    }
}

impl IntoResponse for IntegrationError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "error": self.code,
                "message": self.message,
            })),
        )
            .into_response()
    }
}

impl From<sqlx::Error> for IntegrationError {
    fn from(error: sqlx::Error) -> Self {
        warn!(error = %error, "Gong integration database operation failed");
        Self::internal("A database operation failed")
    }
}

#[derive(Clone)]
enum GongAuth {
    Basic {
        access_key: String,
        access_key_secret: String,
    },
    Bearer {
        access_token: String,
    },
}

#[derive(Clone)]
struct GongConfig {
    auth: GongAuth,
    api_base_url: String,
    workspace_id: Option<String>,
    discovery_generation: String,
}

impl GongConfig {
    fn manual(
        access_key: String,
        access_key_secret: String,
        api_base_url: String,
        workspace_id: Option<String>,
    ) -> Result<Self, IntegrationError> {
        Ok(Self {
            auth: GongAuth::Basic {
                access_key,
                access_key_secret,
            },
            api_base_url: normalize_api_base_url(&api_base_url)?,
            workspace_id,
            discovery_generation: String::new(),
        })
    }

    fn oauth(
        access_token: String,
        api_base_url: String,
        workspace_id: Option<String>,
    ) -> Result<Self, IntegrationError> {
        Ok(Self {
            auth: GongAuth::Bearer { access_token },
            api_base_url: normalize_api_base_url(&api_base_url)?,
            workspace_id,
            discovery_generation: String::new(),
        })
    }
}

struct CredentialCipher {
    cipher: Aes256Gcm,
}

impl CredentialCipher {
    fn from_env() -> Result<Self, IntegrationError> {
        let encoded = std::env::var("INTEGRATION_CREDENTIALS_KEY")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                IntegrationError::unavailable(
                    "Workspace integration credential encryption is not configured",
                )
            })?;
        let key = BASE64.decode(encoded).map_err(|_| {
            IntegrationError::internal("INTEGRATION_CREDENTIALS_KEY is not valid base64")
        })?;
        Self::from_key(&key)
    }

    fn from_key(key: &[u8]) -> Result<Self, IntegrationError> {
        if key.len() != 32 {
            return Err(IntegrationError::internal(
                "INTEGRATION_CREDENTIALS_KEY must decode to exactly 32 bytes",
            ));
        }
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| {
            IntegrationError::internal("Failed to initialize credential encryption")
        })?;
        Ok(Self { cipher })
    }

    fn encrypt(
        &self,
        vault_id: &str,
        field: &str,
        plaintext: &str,
    ) -> Result<Vec<u8>, IntegrationError> {
        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let associated_data = format!("ida:gong:v1:{vault_id}:{field}");
        let ciphertext = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                aes_gcm::aead::Payload {
                    msg: plaintext.as_bytes(),
                    aad: associated_data.as_bytes(),
                },
            )
            .map_err(|_| IntegrationError::internal("Failed to encrypt Gong credentials"))?;
        let mut sealed = Vec::with_capacity(1 + nonce_bytes.len() + ciphertext.len());
        sealed.push(1);
        sealed.extend_from_slice(&nonce_bytes);
        sealed.extend_from_slice(&ciphertext);
        Ok(sealed)
    }

    fn decrypt(
        &self,
        vault_id: &str,
        field: &str,
        sealed: &[u8],
    ) -> Result<String, IntegrationError> {
        if sealed.len() < 14 || sealed[0] != 1 {
            return Err(IntegrationError::internal(
                "Stored Gong credentials use an unsupported encryption format",
            ));
        }
        let associated_data = format!("ida:gong:v1:{vault_id}:{field}");
        let plaintext = self
            .cipher
            .decrypt(
                Nonce::from_slice(&sealed[1..13]),
                aes_gcm::aead::Payload {
                    msg: &sealed[13..],
                    aad: associated_data.as_bytes(),
                },
            )
            .map_err(|_| {
                IntegrationError::internal("Stored Gong credentials could not be decrypted")
            })?;
        String::from_utf8(plaintext)
            .map_err(|_| IntegrationError::internal("Stored Gong credentials are invalid"))
    }
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct ImportSessionRequest {
    vault_id: String,
    session_id: String,
    #[serde(default)]
    force_refresh: bool,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct ImportAccountRequest {
    vault_id: String,
    account_id: String,
    #[serde(default)]
    lookback_days: Option<i64>,
    #[serde(default)]
    force_refresh: bool,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
struct StatusQuery {
    vault_id: String,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct OAuthStartRequest {
    vault_id: String,
}

#[derive(Debug, Deserialize)]
struct OAuthCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct SaveIntegrationRequest {
    vault_id: String,
    access_key: Option<String>,
    access_key_secret: Option<String>,
    api_base_url: String,
    gong_workspace_id: Option<String>,
    enabled: bool,
    #[serde(default)]
    test_connection: bool,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct VaultIntegrationRequest {
    vault_id: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct ImportSessionResponse {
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

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct ImportAccountResponse {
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

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct StatusResponse {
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

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct OAuthStartResponse {
    authorization_url: String,
    expires_at: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct TestIntegrationResponse {
    ok: bool,
    tested_at: String,
}

#[derive(Debug, Deserialize)]
struct GongOAuthTokenResponse {
    access_token: String,
    refresh_token: String,
    expires_in: i64,
    #[serde(default)]
    scope: Option<String>,
    api_base_url_for_customer: String,
}

#[derive(Debug, Deserialize, Default)]
struct GongRecords {
    #[serde(default)]
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExtensiveCallsResponse {
    #[serde(default)]
    records: GongRecords,
    #[serde(default)]
    calls: Vec<GongCall>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct GongCall {
    #[serde(rename = "metaData")]
    metadata: GongCallMetadata,
    #[serde(default)]
    parties: Vec<GongParty>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GongCallMetadata {
    id: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    title: Option<String>,
    started: String,
    #[serde(default)]
    duration: Option<i64>,
    #[serde(default)]
    calendar_event_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GongParty {
    #[serde(default)]
    email_address: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    speaker_id: Option<String>,
    #[serde(default)]
    affiliation: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TranscriptsResponse {
    #[serde(default)]
    records: GongRecords,
    #[serde(default, rename = "callTranscripts")]
    call_transcripts: Vec<GongCallTranscript>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GongCallTranscript {
    call_id: String,
    #[serde(default)]
    transcript: Vec<GongMonologue>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GongMonologue {
    speaker_id: String,
    #[serde(default)]
    sentences: Vec<GongSentence>,
}

#[derive(Debug, Deserialize, Serialize)]
struct GongSentence {
    start: i64,
    #[allow(dead_code)]
    end: i64,
    text: String,
}

struct GongClient {
    config: GongConfig,
    http: reqwest::Client,
}

#[derive(Debug)]
struct AccountDiscoveryResult {
    scanned_calls: usize,
    matching_calls: Vec<GongCall>,
}

#[derive(Debug)]
struct CachedAccountCalls {
    fetched_at: Instant,
    from: DateTime<Utc>,
    calls: Vec<GongCall>,
}

impl CachedAccountCalls {
    fn covers(&self, from: DateTime<Utc>) -> bool {
        self.from <= from
            && self.fetched_at.elapsed() < Duration::from_secs(ACCOUNT_DISCOVERY_CACHE_TTL_SECONDS)
    }
}

fn account_discovery_result(
    calls: &[GongCall],
    account_domains: &HashSet<String>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> AccountDiscoveryResult {
    let mut matching_calls: Vec<GongCall> = calls
        .iter()
        .filter(|call| {
            parse_datetime(&call.metadata.started).is_some_and(|start| start >= from && start < to)
                && call_matches_account_domains(call, account_domains)
        })
        .cloned()
        .collect();
    matching_calls.sort_by(|left, right| {
        left.metadata
            .started
            .cmp(&right.metadata.started)
            .then_with(|| left.metadata.id.cmp(&right.metadata.id))
    });
    AccountDiscoveryResult {
        scanned_calls: calls.len(),
        matching_calls,
    }
}

fn account_discovery_windows(
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
    let mut windows = Vec::new();
    if from >= to {
        return windows;
    }
    // Fixed UTC buckets survive a moving lookback and changing account ranges.
    // Results are trimmed to the caller's exact range after discovery.
    let seconds = ACCOUNT_DISCOVERY_WINDOW_DAYS * 24 * 60 * 60;
    let mut window_from =
        DateTime::from_timestamp(from.timestamp().div_euclid(seconds) * seconds, 0)
            .expect("valid discovery window");
    while window_from < to {
        let window_to = (window_from + ChronoDuration::days(ACCOUNT_DISCOVERY_WINDOW_DAYS)).min(to);
        windows.push((window_from, window_to));
        window_from = window_to;
    }
    windows
}

#[derive(sqlx::FromRow)]
struct StoredDiscoveryWindow {
    window_from: i64,
    window_to: i64,
    fetched_at: i64,
    calls_json: String,
}

impl StoredDiscoveryWindow {
    fn is_fresh(&self, requested_to: DateTime<Utc>, now: DateTime<Utc>) -> bool {
        let recent = requested_to > now - ChronoDuration::days(ACCOUNT_DISCOVERY_RECENT_DAYS);
        let ttl = if recent {
            ACCOUNT_DISCOVERY_CACHE_TTL_SECONDS as i64
        } else {
            ACCOUNT_DISCOVERY_HISTORY_TTL_SECONDS
        };
        // A partial bucket must never become a supposedly complete historical
        // bucket. Recent checks may reuse at most ten minutes of cached data.
        let coverage_slack = if recent { ttl } else { 0 };
        self.fetched_at <= now.timestamp()
            && now.timestamp() - self.fetched_at < ttl
            && self.window_to >= requested_to.timestamp() - coverage_slack
    }
}

impl GongClient {
    fn new(config: GongConfig) -> Result<Self, IntegrationError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .user_agent(concat!("ida-server/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| {
                IntegrationError::internal(format!("Failed to create Gong client: {error}"))
            })?;
        Ok(Self { config, http })
    }

    async fn throttle(&self) {
        let mut last_request = GONG_REQUEST_CLOCK.lock().await;
        let minimum_interval = Duration::from_millis(350);
        let elapsed = last_request.elapsed();
        if elapsed < minimum_interval {
            tokio::time::sleep(minimum_interval - elapsed).await;
        }
        *last_request = Instant::now();
    }

    async fn post_json<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &Value,
        not_found_is_empty: bool,
    ) -> Result<Option<T>, IntegrationError> {
        let url = format!("{}{}", self.config.api_base_url, path);

        for attempt in 0..=3 {
            self.throttle().await;
            let request = self.http.post(&url);
            let request = match &self.config.auth {
                GongAuth::Basic {
                    access_key,
                    access_key_secret,
                } => request.basic_auth(access_key, Some(access_key_secret)),
                GongAuth::Bearer { access_token } => request.bearer_auth(access_token),
            };
            let response = request.json(body).send().await.map_err(|error| {
                IntegrationError::unavailable(format!("Gong request failed: {error}"))
            })?;

            let status = response.status();
            let retryable_status = status == ReqwestStatusCode::TOO_MANY_REQUESTS
                || status == ReqwestStatusCode::BAD_GATEWAY
                || status == ReqwestStatusCode::SERVICE_UNAVAILABLE
                || status == ReqwestStatusCode::GATEWAY_TIMEOUT;
            if retryable_status && attempt < 3 {
                let retry_seconds = response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<u64>().ok())
                    .unwrap_or(1_u64 << attempt)
                    .min(60);
                warn!(
                    path,
                    %status,
                    attempt = attempt + 1,
                    retry_seconds,
                    "Retrying transient Gong response"
                );
                tokio::time::sleep(Duration::from_secs(retry_seconds)).await;
                continue;
            }
            if status == ReqwestStatusCode::NOT_FOUND && not_found_is_empty {
                return Ok(None);
            }

            let response_body = response.text().await.map_err(|error| {
                IntegrationError::unavailable(format!("Failed to read Gong response: {error}"))
            })?;
            if !status.is_success() {
                let preview: String = response_body.chars().take(300).collect();
                return Err(IntegrationError::unavailable(format!(
                    "Gong returned HTTP {status}: {preview}"
                )));
            }

            return serde_json::from_str(&response_body)
                .map(Some)
                .map_err(|error| {
                    IntegrationError::unavailable(format!(
                        "Gong returned an unexpected response: {error}"
                    ))
                });
        }

        Err(IntegrationError::unavailable(
            "Gong rate limit retries were exhausted",
        ))
    }

    fn filter(&self, from: DateTime<Utc>, to: DateTime<Utc>, call_ids: Option<&[String]>) -> Value {
        let mut filter = serde_json::Map::new();
        filter.insert(
            "fromDateTime".to_string(),
            Value::String(format_datetime(from)),
        );
        filter.insert("toDateTime".to_string(), Value::String(format_datetime(to)));
        if let Some(workspace_id) = &self.config.workspace_id {
            filter.insert(
                "workspaceId".to_string(),
                Value::String(workspace_id.clone()),
            );
        }
        if let Some(call_ids) = call_ids {
            filter.insert(
                "callIds".to_string(),
                Value::Array(call_ids.iter().cloned().map(Value::String).collect()),
            );
        }
        Value::Object(filter)
    }

    async fn fetch_calls(
        &self,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Vec<GongCall>, IntegrationError> {
        let filter = self.filter(from, to, None);
        let mut cursor: Option<String> = None;
        let mut seen_cursors = HashSet::new();
        let mut calls = Vec::new();

        for _ in 0..MAX_PAGES {
            let mut body = json!({
                "filter": filter,
                "contentSelector": {
                    "context": "None",
                    "exposedFields": { "parties": true }
                }
            });
            if let Some(value) = &cursor {
                body["cursor"] = Value::String(value.clone());
            }

            let Some(mut page) = self
                .post_json::<ExtensiveCallsResponse>("/v2/calls/extensive", &body, true)
                .await?
            else {
                return Ok(calls);
            };
            calls.append(&mut page.calls);
            match page.records.cursor {
                Some(next) if seen_cursors.insert(next.clone()) => cursor = Some(next),
                Some(_) => {
                    return Err(IntegrationError::unavailable(
                        "Gong returned a repeated pagination cursor",
                    ))
                }
                None => return Ok(calls),
            }
        }
        Err(IntegrationError::unavailable(
            "Gong call pagination exceeded the safety limit",
        ))
    }

    fn discovery_cache_key(&self, vault_id: &str) -> String {
        let scope = json!([
            vault_id,
            self.config.discovery_generation,
            self.config.api_base_url,
            self.config.workspace_id,
        ]);
        hex::encode(Sha256::digest(scope.to_string().as_bytes()))
    }

    async fn fetch_account_calls(
        &self,
        pool: &PgPool,
        vault_id: &str,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        account_domains: &HashSet<String>,
        force_refresh: bool,
    ) -> Result<AccountDiscoveryResult, IntegrationError> {
        let started = Instant::now();
        let cache_key = self.discovery_cache_key(vault_id);
        if !force_refresh {
            let cache = ACCOUNT_DISCOVERY_CACHE.lock().await;
            if let Some(entry) = cache.get(&cache_key).filter(|entry| entry.covers(from)) {
                return Ok(account_discovery_result(
                    &entry.calls,
                    account_domains,
                    from,
                    to,
                ));
            }
        }

        // Coalesce simultaneous account checks in the same workspace. The
        // first request performs the Gong-wide scan; the others reuse it.
        let discovery_lock = {
            let mut locks = ACCOUNT_DISCOVERY_LOCKS.lock().await;
            locks
                .entry(cache_key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _discovery_guard = discovery_lock.lock().await;

        if !force_refresh {
            let cache = ACCOUNT_DISCOVERY_CACHE.lock().await;
            if let Some(entry) = cache.get(&cache_key).filter(|entry| entry.covers(from)) {
                return Ok(account_discovery_result(
                    &entry.calls,
                    account_domains,
                    from,
                    to,
                ));
            }
        }

        let windows = account_discovery_windows(from, to);
        let stored: Vec<StoredDiscoveryWindow> = if force_refresh {
            Vec::new()
        } else {
            sqlx::query_as(
                "SELECT window_from, window_to, fetched_at, calls_json
                 FROM gong_discovery_windows
                 WHERE vault_id = $1 AND scope_key = $2
                   AND window_to > $3 AND window_from < $4",
            )
            .bind(vault_id)
            .bind(&cache_key)
            .bind(from.timestamp())
            .bind(to.timestamp())
            .fetch_all(pool)
            .await?
        };
        let mut stored: HashMap<i64, StoredDiscoveryWindow> = stored
            .into_iter()
            .map(|entry| (entry.window_from, entry))
            .collect();
        let mut window_results = Vec::new();
        let mut missing_windows = Vec::new();
        for (window_from, window_to) in windows {
            let cached_calls = stored
                .remove(&window_from.timestamp())
                .filter(|entry| entry.is_fresh(window_to, to))
                .and_then(|entry| serde_json::from_str::<Vec<GongCall>>(&entry.calls_json).ok());
            if let Some(calls) = cached_calls {
                window_results.push(calls);
            } else {
                missing_windows.push((window_from, window_to));
            }
        }
        let cached_windows = window_results.len();
        let fetched_windows = missing_windows.len();
        // Persist each completed bucket before moving on, so a timeout or a
        // failed page does not discard progress in other buckets. Failed or
        // partial pagination is never marked complete.
        let fetched: Vec<Vec<GongCall>> = stream::iter(missing_windows)
            .map(|(window_from, window_to)| {
                let cache_key = &cache_key;
                async move {
                    let calls = self.fetch_calls(window_from, window_to).await?;
                    let calls_json = serde_json::to_string(&calls).map_err(|error| {
                        IntegrationError::internal(format!("Failed to cache Gong calls: {error}"))
                    })?;
                    sqlx::query(
                        "INSERT INTO gong_discovery_windows
                            (vault_id, scope_key, window_from, window_to, fetched_at, calls_json)
                         VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (vault_id, scope_key, window_from) DO UPDATE SET
                            window_to = EXCLUDED.window_to,
                            fetched_at = EXCLUDED.fetched_at,
                            calls_json = EXCLUDED.calls_json
                         WHERE gong_discovery_windows.fetched_at <= EXCLUDED.fetched_at",
                    )
                    .bind(vault_id)
                    .bind(cache_key)
                    .bind(window_from.timestamp())
                    .bind(window_to.timestamp())
                    .bind(to.timestamp())
                    .bind(calls_json)
                    .execute(pool)
                    .await?;
                    Ok::<_, IntegrationError>(calls)
                }
            })
            .buffer_unordered(ACCOUNT_DISCOVERY_MAX_IN_FLIGHT)
            .try_collect()
            .await?;
        window_results.extend(fetched);
        sqlx::query(
            "DELETE FROM gong_discovery_windows
             WHERE vault_id = $1 AND window_to < $2",
        )
        .bind(vault_id)
        .bind((to - ChronoDuration::days(ACCOUNT_IMPORT_MAX_LOOKBACK_DAYS)).timestamp())
        .execute(pool)
        .await?;
        info!(
            vault_id,
            cached_windows,
            fetched_windows,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "Gong account discovery cache lookup completed"
        );

        let mut calls_by_id = HashMap::new();
        for window_calls in window_results {
            for call in window_calls {
                calls_by_id.entry(call.metadata.id.clone()).or_insert(call);
            }
        }
        let calls: Vec<GongCall> = calls_by_id.into_values().collect();
        let result = account_discovery_result(&calls, account_domains, from, to);

        let mut cache = ACCOUNT_DISCOVERY_CACHE.lock().await;
        cache.retain(|_, entry| entry.covers(entry.from));
        cache.insert(
            cache_key.to_string(),
            CachedAccountCalls {
                fetched_at: Instant::now(),
                from,
                calls,
            },
        );

        Ok(result)
    }

    async fn test_connection(&self) -> Result<(), IntegrationError> {
        let to = Utc::now();
        let from = to - ChronoDuration::minutes(1);
        let body = json!({
            "filter": self.filter(from, to, None),
            "contentSelector": {
                "context": "None",
                "exposedFields": { "parties": false }
            }
        });
        let _ = self
            .post_json::<ExtensiveCallsResponse>("/v2/calls/extensive", &body, true)
            .await?;
        Ok(())
    }

    async fn fetch_transcripts(
        &self,
        call_ids: &[String],
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<HashMap<String, GongCallTranscript>, IntegrationError> {
        if call_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let filter = self.filter(from, to, Some(call_ids));
        let mut cursor: Option<String> = None;
        let mut seen_cursors = HashSet::new();
        let mut transcripts = HashMap::new();

        for _ in 0..MAX_PAGES {
            let mut body = json!({ "filter": filter });
            if let Some(value) = &cursor {
                body["cursor"] = Value::String(value.clone());
            }
            let Some(page) = self
                .post_json::<TranscriptsResponse>("/v2/calls/transcript", &body, true)
                .await?
            else {
                return Ok(transcripts);
            };
            for transcript in page.call_transcripts {
                transcripts.insert(transcript.call_id.clone(), transcript);
            }
            match page.records.cursor {
                Some(next) if seen_cursors.insert(next.clone()) => cursor = Some(next),
                Some(_) => {
                    return Err(IntegrationError::unavailable(
                        "Gong returned a repeated transcript pagination cursor",
                    ))
                }
                None => return Ok(transcripts),
            }
        }
        Err(IntegrationError::unavailable(
            "Gong transcript pagination exceeded the safety limit",
        ))
    }
}

#[derive(Debug)]
struct SelectedSession {
    id: String,
    calendar_event_id: String,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    account_id: Option<String>,
}

#[derive(Debug, Default)]
struct ImportedCall {
    account_matched: bool,
    transcript_segments: usize,
}

async fn require_vault_access(
    state: &AuthState,
    user: &AuthenticatedUser,
    vault_id: &str,
    write: bool,
) -> Result<(), IntegrationError> {
    let allowed = if write {
        state
            .db
            .can_write_vault(vault_id, &user.email, &user.writable_orgs)
            .await
    } else {
        state
            .db
            .can_read_vault(vault_id, &user.email, &user.org_ids)
            .await
    }
    .map_err(|error| {
        warn!(error = %error, vault_id, "Failed to check Gong workspace access");
        IntegrationError::internal("Failed to check workspace access")
    })?;

    if allowed {
        Ok(())
    } else {
        Err(IntegrationError::forbidden(format!(
            "{} access to this workspace is required",
            if write { "Write" } else { "Read" }
        )))
    }
}

async fn require_vault_admin(
    state: &AuthState,
    user: &AuthenticatedUser,
    vault_id: &str,
) -> Result<(), IntegrationError> {
    let allowed = state
        .db
        .can_admin_vault(vault_id, &user.email)
        .await
        .map_err(|error| {
            warn!(error = %error, vault_id, "Failed to check Gong integration admin access");
            IntegrationError::internal("Failed to check workspace admin access")
        })?;
    if allowed {
        Ok(())
    } else {
        Err(IntegrationError::forbidden(
            "Workspace admin access is required to manage Gong",
        ))
    }
}

#[derive(sqlx::FromRow)]
struct GongIntegrationRow {
    auth_type: String,
    access_key_ciphertext: Option<Vec<u8>>,
    access_key_secret_ciphertext: Option<Vec<u8>>,
    oauth_access_token_ciphertext: Option<Vec<u8>>,
    oauth_refresh_token_ciphertext: Option<Vec<u8>>,
    oauth_access_token_expires_at: Option<i64>,
    api_base_url: String,
    gong_workspace_id: Option<String>,
    enabled: bool,
    discovery_generation: String,
}

fn nonempty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn gong_oauth_config() -> Result<(String, String, String), IntegrationError> {
    let client_id = nonempty_env("GONG_OAUTH_CLIENT_ID");
    let client_secret = nonempty_env("GONG_OAUTH_CLIENT_SECRET");
    let redirect_uri = nonempty_env("GONG_OAUTH_REDIRECT_URI");
    match (client_id, client_secret, redirect_uri) {
        (Some(client_id), Some(client_secret), Some(redirect_uri)) => {
            let parsed = reqwest::Url::parse(&redirect_uri).map_err(|_| {
                IntegrationError::internal("GONG_OAUTH_REDIRECT_URI is not a valid URL")
            })?;
            if parsed.scheme() != "https"
                && !(cfg!(debug_assertions)
                    && parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1")))
            {
                return Err(IntegrationError::internal(
                    "GONG_OAUTH_REDIRECT_URI must use HTTPS",
                ));
            }
            Ok((client_id, client_secret, redirect_uri))
        }
        _ => Err(IntegrationError::unavailable(
            "Gong OAuth is not configured on Ida's server",
        )),
    }
}

fn gong_oauth_available() -> bool {
    gong_oauth_config().is_ok()
}

async fn request_oauth_token(
    client_id: &str,
    client_secret: &str,
    parameters: &[(&str, String)],
) -> Result<GongOAuthTokenResponse, IntegrationError> {
    let response = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| {
            IntegrationError::internal(format!("Failed to create HTTP client: {error}"))
        })?
        .post(GONG_OAUTH_TOKEN_URL)
        .basic_auth(client_id, Some(client_secret))
        .query(parameters)
        .send()
        .await
        .map_err(|error| {
            IntegrationError::unavailable(format!("Gong OAuth token request failed: {error}"))
        })?;
    let status = response.status();
    let body = response.text().await.map_err(|error| {
        IntegrationError::unavailable(format!("Failed to read Gong OAuth response: {error}"))
    })?;
    if !status.is_success() {
        warn!(status = %status, "Gong OAuth token exchange was rejected");
        return Err(IntegrationError::unavailable(format!(
            "Gong rejected the OAuth token request (HTTP {status})"
        )));
    }
    let token: GongOAuthTokenResponse = serde_json::from_str(&body).map_err(|error| {
        IntegrationError::unavailable(format!(
            "Gong returned an unexpected OAuth response: {error}"
        ))
    })?;
    if token.access_token.trim().is_empty()
        || token.refresh_token.trim().is_empty()
        || token.expires_in <= 0
    {
        return Err(IntegrationError::unavailable(
            "Gong returned incomplete OAuth credentials",
        ));
    }
    normalize_api_base_url(&token.api_base_url_for_customer)?;
    Ok(token)
}

async fn fetch_gong_integration_row(
    state: &AuthState,
    vault_id: &str,
) -> Result<Option<GongIntegrationRow>, IntegrationError> {
    Ok(sqlx::query_as(
        "SELECT auth_type, access_key_ciphertext, access_key_secret_ciphertext,
                oauth_access_token_ciphertext, oauth_refresh_token_ciphertext,
                oauth_access_token_expires_at, api_base_url, gong_workspace_id, enabled, discovery_generation
         FROM gong_integrations
         WHERE vault_id = $1",
    )
    .bind(vault_id)
    .fetch_optional(state.db.get_pool())
    .await?)
}

fn config_from_row(
    cipher: &CredentialCipher,
    vault_id: &str,
    row: &GongIntegrationRow,
) -> Result<GongConfig, IntegrationError> {
    let mut config = match row.auth_type.as_str() {
        "manual" => GongConfig::manual(
            cipher.decrypt(
                vault_id,
                "access_key",
                row.access_key_ciphertext.as_deref().ok_or_else(|| {
                    IntegrationError::internal("Stored Gong access key is missing")
                })?,
            )?,
            cipher.decrypt(
                vault_id,
                "access_key_secret",
                row.access_key_secret_ciphertext.as_deref().ok_or_else(|| {
                    IntegrationError::internal("Stored Gong access key secret is missing")
                })?,
            )?,
            row.api_base_url.clone(),
            row.gong_workspace_id.clone(),
        ),
        "oauth" => GongConfig::oauth(
            cipher.decrypt(
                vault_id,
                "oauth_access_token",
                row.oauth_access_token_ciphertext
                    .as_deref()
                    .ok_or_else(|| {
                        IntegrationError::internal("Stored Gong OAuth access token is missing")
                    })?,
            )?,
            row.api_base_url.clone(),
            row.gong_workspace_id.clone(),
        ),
        _ => Err(IntegrationError::internal(
            "Stored Gong authentication type is invalid",
        )),
    }?;
    config.discovery_generation = row.discovery_generation.clone();
    Ok(config)
}

async fn load_gong_config(
    state: &AuthState,
    vault_id: &str,
    require_enabled: bool,
) -> Result<GongConfig, IntegrationError> {
    let mut row = fetch_gong_integration_row(state, vault_id)
        .await?
        .ok_or_else(|| IntegrationError::unavailable("Gong is not connected for this workspace"))?;
    if require_enabled && !row.enabled {
        return Err(IntegrationError::unavailable(
            "Gong is disabled for this workspace",
        ));
    }
    let cipher = CredentialCipher::from_env()?;
    if row.auth_type != "oauth"
        || row.oauth_access_token_expires_at.unwrap_or(0)
            > Utc::now().timestamp() + OAUTH_REFRESH_SKEW_SECONDS
    {
        return config_from_row(&cipher, vault_id, &row);
    }

    // Re-read under a process-wide refresh lock. A database row lock extends
    // the same refresh-token rotation guarantee across Ida server processes.
    let _refresh_guard = GONG_OAUTH_REFRESH_LOCK.lock().await;
    let mut refresh_transaction = state.db.get_pool().begin().await?;
    row = sqlx::query_as(
        "SELECT auth_type, access_key_ciphertext, access_key_secret_ciphertext,
                oauth_access_token_ciphertext, oauth_refresh_token_ciphertext,
                oauth_access_token_expires_at, api_base_url, gong_workspace_id, enabled, discovery_generation
         FROM gong_integrations
         WHERE vault_id = $1
         FOR UPDATE",
    )
    .bind(vault_id)
    .fetch_optional(&mut *refresh_transaction)
    .await?
    .ok_or_else(|| IntegrationError::unavailable("Gong is not connected for this workspace"))?;
    if row.auth_type != "oauth"
        || row.oauth_access_token_expires_at.unwrap_or(0)
            > Utc::now().timestamp() + OAUTH_REFRESH_SKEW_SECONDS
    {
        let config = config_from_row(&cipher, vault_id, &row)?;
        refresh_transaction.commit().await?;
        return Ok(config);
    }

    let refresh_token = cipher.decrypt(
        vault_id,
        "oauth_refresh_token",
        row.oauth_refresh_token_ciphertext
            .as_deref()
            .ok_or_else(|| {
                IntegrationError::internal("Stored Gong OAuth refresh token is missing")
            })?,
    )?;
    let (client_id, client_secret, _) = gong_oauth_config()?;
    let token = request_oauth_token(
        &client_id,
        &client_secret,
        &[
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", refresh_token),
        ],
    )
    .await?;
    let api_base_url = normalize_api_base_url(&token.api_base_url_for_customer)?;
    let expires_at = Utc::now().timestamp().saturating_add(token.expires_in);
    let access_token_ciphertext =
        cipher.encrypt(vault_id, "oauth_access_token", &token.access_token)?;
    let refresh_token_ciphertext =
        cipher.encrypt(vault_id, "oauth_refresh_token", &token.refresh_token)?;
    sqlx::query(
        "UPDATE gong_integrations
         SET oauth_access_token_ciphertext = $2,
             oauth_refresh_token_ciphertext = $3,
             oauth_access_token_expires_at = $4,
             oauth_scope = COALESCE($5, oauth_scope),
             api_base_url = $6,
             updated_at = $7
         WHERE vault_id = $1 AND auth_type = 'oauth'",
    )
    .bind(vault_id)
    .bind(access_token_ciphertext)
    .bind(refresh_token_ciphertext)
    .bind(expires_at)
    .bind(token.scope.as_deref())
    .bind(&api_base_url)
    .bind(Utc::now().timestamp())
    .execute(&mut *refresh_transaction)
    .await?;
    refresh_transaction.commit().await?;

    let mut config = GongConfig::oauth(token.access_token, api_base_url, row.gong_workspace_id)?;
    config.discovery_generation = row.discovery_generation;
    Ok(config)
}

fn parse_datetime(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|value| value.with_timezone(&Utc))
}

fn format_datetime(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn timestamp_to_datetime(value: Option<i64>) -> Option<String> {
    value
        .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
        .map(format_datetime)
}

fn canonical_calendar_event_id(value: &str) -> String {
    let trimmed = value.trim();
    let lowercase = trimmed.to_ascii_lowercase();
    if lowercase.ends_with("@google.com") {
        trimmed[..trimmed.len() - "@google.com".len()].to_string()
    } else {
        trimmed.to_string()
    }
}

fn calendar_event_ids_match(ida_event_id: &str, gong_event_id: &str) -> bool {
    canonical_calendar_event_id(ida_event_id) == canonical_calendar_event_id(gong_event_id)
}

async fn load_selected_session(
    state: &AuthState,
    vault_id: &str,
    session_id: &str,
) -> Result<SelectedSession, IntegrationError> {
    type SessionRow = (
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        Option<i64>,
        Option<String>,
    );
    let row: Option<SessionRow> = sqlx::query_as(
        "SELECT calendar_event_id, calendar_event_start, calendar_event_end,
                created_at, ended_at, account_id
         FROM vault_sessions
         WHERE vault_id = $1 AND id = $2 AND deleted = false
         ORDER BY updated_at DESC
         LIMIT 1",
    )
    .bind(vault_id)
    .bind(session_id)
    .fetch_optional(state.db.get_pool())
    .await?;
    let (calendar_event_id, start_iso, end_iso, created_at, ended_at, account_id) =
        row.ok_or_else(|| IntegrationError::not_found("The selected Ida session was not found"))?;
    let calendar_event_id = calendar_event_id
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_string();
    if calendar_event_id.is_empty() {
        return Err(IntegrationError::bad_request(
            "Link this Ida session to a calendar event before importing from Gong",
        ));
    }

    let start = start_iso
        .as_deref()
        .and_then(parse_datetime)
        .or_else(|| DateTime::from_timestamp(created_at, 0))
        .ok_or_else(|| IntegrationError::internal("The session has an invalid start time"))?;
    let end = end_iso
        .as_deref()
        .and_then(parse_datetime)
        .or_else(|| ended_at.and_then(|value| DateTime::from_timestamp(value, 0)))
        .unwrap_or(start + ChronoDuration::hours(2));

    Ok(SelectedSession {
        id: session_id.to_string(),
        calendar_event_id,
        start,
        end: end.max(start),
        account_id,
    })
}

fn search_window(session: &SelectedSession) -> (DateTime<Utc>, DateTime<Utc>) {
    let from = session.start - ChronoDuration::hours(SEARCH_PADDING_HOURS);
    let desired_to = session.end + ChronoDuration::hours(SEARCH_PADDING_HOURS);
    let maximum_to = from + ChronoDuration::hours(MAX_SEARCH_WINDOW_HOURS);
    (from, desired_to.min(maximum_to))
}

#[derive(Debug)]
struct AccountCallSession {
    session: SelectedSession,
    created: bool,
}

async fn resolve_account_call_session(
    state: &AuthState,
    vault_id: &str,
    account_id: &str,
    importer_email: &str,
    call: &GongCall,
) -> Result<Option<AccountCallSession>, IntegrationError> {
    let started = parse_datetime(&call.metadata.started)
        .ok_or_else(|| IntegrationError::unavailable("Gong returned an invalid call start"))?;
    let duration = call.metadata.duration.unwrap_or_default().max(0);
    let ended = started + ChronoDuration::seconds(duration);

    type ExistingSessionRow = (String, Option<String>, Option<String>);
    let linked: Option<ExistingSessionRow> = sqlx::query_as(
        "SELECT s.id, s.account_id, s.calendar_event_id
         FROM gong_calls c
         JOIN vault_sessions s
           ON s.vault_id = c.vault_id AND s.id = c.session_id
         WHERE c.vault_id = $1
           AND c.gong_call_id = $2
           AND s.deleted = false
         ORDER BY s.updated_at DESC
         LIMIT 1",
    )
    .bind(vault_id)
    .bind(&call.metadata.id)
    .fetch_optional(state.db.get_pool())
    .await?;

    // Calendar event identity wins over a previous Gong-call association. This
    // keeps split/reprocessed Gong calls on the one canonical timeline meeting
    // and lets a later Google Calendar sync replace an earlier Gong-only shell.
    let calendar_match = if let Some(calendar_event_id) = call
        .metadata
        .calendar_event_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let canonical_event_id = canonical_calendar_event_id(calendar_event_id);
        sqlx::query_as(
            "SELECT id, account_id, calendar_event_id
             FROM vault_sessions
             WHERE vault_id = $1
               AND deleted = false
               AND calendar_event_id IS NOT NULL
               AND (
                 CASE
                   WHEN LOWER(TRIM(calendar_event_id)) LIKE '%@google.com'
                   THEN LEFT(TRIM(calendar_event_id), LENGTH(TRIM(calendar_event_id)) - 11)
                   ELSE TRIM(calendar_event_id)
                 END
               ) = $2
             ORDER BY
               CASE WHEN account_id = $3 THEN 0 WHEN account_id IS NULL THEN 1 ELSE 2 END,
               updated_at DESC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(canonical_event_id)
        .bind(account_id)
        .fetch_optional(state.db.get_pool())
        .await?
    } else {
        None
    };
    let existing = calendar_match.or(linked);

    if let Some((session_id, existing_account_id, calendar_event_id)) = existing {
        if existing_account_id
            .as_deref()
            .is_some_and(|existing_account_id| existing_account_id != account_id)
        {
            return Ok(None);
        }
        if existing_account_id.is_none() {
            let mut tx = state.db.get_pool().begin().await?;
            let updated_at =
                next_vault_write_version(&mut tx, vault_id, Utc::now().timestamp()).await?;
            sqlx::query(
                "UPDATE vault_sessions
                 SET account_id = $3, updated_at = $4
                 WHERE vault_id = $1 AND id = $2 AND account_id IS NULL AND deleted = false",
            )
            .bind(vault_id)
            .bind(&session_id)
            .bind(account_id)
            .bind(updated_at)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        return Ok(Some(AccountCallSession {
            session: SelectedSession {
                id: session_id,
                calendar_event_id: calendar_event_id
                    .or_else(|| call.metadata.calendar_event_id.clone())
                    .unwrap_or_default(),
                start: started,
                end: ended.max(started),
                account_id: Some(account_id.to_string()),
            },
            created: false,
        }));
    }

    let session_id = deterministic_gong_session_id(
        vault_id,
        &call.metadata.id,
        call.metadata.calendar_event_id.as_deref(),
    );
    let title = call
        .metadata
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Gong meeting");
    let calendar_event_id = call
        .metadata
        .calendar_event_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let metadata = json!({
        "source": "gong",
        "gongCallId": call.metadata.id,
        "gongUrl": call.metadata.url,
        "durationSource": GONG_DURATION_SOURCE,
    })
    .to_string();
    let mut tx = state.db.get_pool().begin().await?;
    let updated_at = next_vault_write_version(&mut tx, vault_id, Utc::now().timestamp()).await?;
    sqlx::query(
        "INSERT INTO vault_sessions
            (id, owner_email, vault_id, account_id, title, slug, created_at,
             ended_at, total_duration, metadata, calendar_event_id,
             calendar_event_status, calendar_event_summary, calendar_event_start,
             calendar_event_end, meeting_class, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11, $5, $12, $13,
                 'external', $14, false)
         ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
            account_id = EXCLUDED.account_id,
            title = COALESCE(vault_sessions.title, EXCLUDED.title),
            ended_at = COALESCE(vault_sessions.ended_at, EXCLUDED.ended_at),
            total_duration = CASE
                WHEN COALESCE(vault_sessions.total_duration, 0) <= 0
                THEN EXCLUDED.total_duration
                ELSE vault_sessions.total_duration
            END,
            metadata = COALESCE(vault_sessions.metadata, EXCLUDED.metadata),
            calendar_event_id = COALESCE(vault_sessions.calendar_event_id, EXCLUDED.calendar_event_id),
            calendar_event_status = COALESCE(vault_sessions.calendar_event_status, EXCLUDED.calendar_event_status),
            calendar_event_summary = COALESCE(vault_sessions.calendar_event_summary, EXCLUDED.calendar_event_summary),
            calendar_event_start = COALESCE(vault_sessions.calendar_event_start, EXCLUDED.calendar_event_start),
            calendar_event_end = COALESCE(vault_sessions.calendar_event_end, EXCLUDED.calendar_event_end),
            meeting_class = COALESCE(vault_sessions.meeting_class, EXCLUDED.meeting_class),
            updated_at = GREATEST(vault_sessions.updated_at, EXCLUDED.updated_at),
            deleted = false",
    )
    .bind(&session_id)
    .bind(importer_email)
    .bind(vault_id)
    .bind(account_id)
    .bind(title)
    .bind(started.timestamp())
    .bind((duration > 0).then_some(ended.timestamp()))
    .bind((duration > 0).then_some(duration))
    .bind(metadata)
    .bind(calendar_event_id)
    .bind(calendar_event_id.map(|_| "confirmed"))
    .bind(format_datetime(started))
    .bind((duration > 0).then(|| format_datetime(ended)))
    .bind(updated_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    Ok(Some(AccountCallSession {
        session: SelectedSession {
            id: session_id,
            calendar_event_id: calendar_event_id.unwrap_or_default().to_string(),
            start: started,
            end: ended.max(started),
            account_id: Some(account_id.to_string()),
        },
        created: true,
    }))
}

async fn upsert_discovered_gong_call(
    state: &AuthState,
    vault_id: &str,
    account_id: &str,
    importer_email: &str,
    session_id: &str,
    call: &GongCall,
) -> Result<(), IntegrationError> {
    let started_at = parse_datetime(&call.metadata.started)
        .ok_or_else(|| IntegrationError::unavailable("Gong returned an invalid call start"))?
        .timestamp();
    sqlx::query(
        "INSERT INTO gong_calls
            (vault_id, gong_call_id, session_id, account_id, gong_url, title,
             started_at, duration, calendar_event_id, imported_by, transcript_hash,
             transcript_segment_count, last_imported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, 0, $11)
         ON CONFLICT (vault_id, gong_call_id) DO UPDATE SET
            session_id = EXCLUDED.session_id,
            account_id = EXCLUDED.account_id,
            gong_url = EXCLUDED.gong_url,
            title = EXCLUDED.title,
            started_at = EXCLUDED.started_at,
            duration = EXCLUDED.duration,
            calendar_event_id = EXCLUDED.calendar_event_id,
            imported_by = EXCLUDED.imported_by,
            last_imported_at = EXCLUDED.last_imported_at",
    )
    .bind(vault_id)
    .bind(&call.metadata.id)
    .bind(session_id)
    .bind(account_id)
    .bind(call.metadata.url.as_deref())
    .bind(call.metadata.title.as_deref())
    .bind(started_at)
    .bind(call.metadata.duration)
    .bind(call.metadata.calendar_event_id.as_deref())
    .bind(importer_email)
    .bind(Utc::now().timestamp())
    .execute(state.db.get_pool())
    .await?;
    Ok(())
}

fn normalize_domain(value: &str) -> Option<String> {
    let mut normalized = value.trim().to_ascii_lowercase();
    if let Some((_, after_scheme)) = normalized.split_once("://") {
        normalized = after_scheme.to_string();
    }
    normalized = normalized
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default()
        .trim_start_matches("www.")
        .trim_end_matches('.')
        .to_string();
    if normalized.contains('.') && !normalized.contains('@') {
        Some(normalized)
    } else {
        None
    }
}

fn parse_account_domains(value: &str) -> HashSet<String> {
    value
        .split(|character| matches!(character, ',' | ';' | '\n'))
        .filter_map(normalize_domain)
        .collect()
}

fn call_matches_account_domains(call: &GongCall, account_domains: &HashSet<String>) -> bool {
    call.parties.iter().any(|party| {
        party
            .email_address
            .as_deref()
            .and_then(|email| email.rsplit_once('@').map(|(_, domain)| domain))
            .and_then(normalize_domain)
            .is_some_and(|domain| account_domains.contains(&domain))
    })
}

fn external_party_domains(call: &GongCall) -> HashSet<String> {
    call.parties
        .iter()
        .filter(|party| {
            party
                .affiliation
                .as_deref()
                .is_some_and(|value| value.eq_ignore_ascii_case("external"))
        })
        .filter_map(|party| party.email_address.as_deref())
        .filter_map(|email| email.rsplit_once('@').map(|(_, domain)| domain))
        .filter_map(normalize_domain)
        .collect()
}

async fn match_account(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    call: &GongCall,
) -> Result<Option<String>, IntegrationError> {
    let external_domains = external_party_domains(call);
    if external_domains.is_empty() {
        return Ok(None);
    }
    let accounts: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT id, domain FROM vault_accounts
         WHERE vault_id = $1 AND deleted = false AND domain IS NOT NULL",
    )
    .bind(vault_id)
    .fetch_all(&mut **tx)
    .await?;
    let matched: HashSet<String> = accounts
        .into_iter()
        .filter_map(|(id, domain)| {
            domain
                .as_deref()
                .and_then(normalize_domain)
                .filter(|domain| external_domains.contains(domain))
                .map(|_| id)
        })
        .collect();
    if matched.len() == 1 {
        Ok(matched.into_iter().next())
    } else {
        Ok(None)
    }
}

fn deterministic_transcript_id(call_id: &str, index: usize) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("gong:transcript:{call_id}:{index}").as_bytes(),
    )
    .to_string()
}

fn deterministic_gong_session_id(
    vault_id: &str,
    call_id: &str,
    calendar_event_id: Option<&str>,
) -> String {
    let meeting_identity = calendar_event_id
        .map(canonical_calendar_event_id)
        .filter(|value| !value.is_empty())
        .map(|event_id| format!("gcal:{event_id}"))
        .unwrap_or_else(|| format!("call:{call_id}"));
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("gong:session:{vault_id}:{meeting_identity}").as_bytes(),
    )
    .to_string()
}

fn speaker_names(call: &GongCall) -> HashMap<String, String> {
    call.parties
        .iter()
        .filter_map(|party| {
            let speaker_id = party.speaker_id.as_ref()?;
            let label = party
                .name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .or(party.email_address.as_deref())
                .unwrap_or("Unknown speaker");
            Some((speaker_id.clone(), label.to_string()))
        })
        .collect()
}

fn normalized_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

fn infer_display_name_from_email(email: &str) -> Option<String> {
    let local_part = email.split('@').next()?.trim();
    if local_part.is_empty() {
        return None;
    }

    let words = local_part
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
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();

    (!words.is_empty()).then(|| words.join(" "))
}

fn normalize_party_email(value: Option<&str>) -> Option<String> {
    let email = value?.trim().to_lowercase();
    if email.contains('@') {
        Some(email)
    } else {
        None
    }
}

fn party_is_internal(party: &GongParty) -> bool {
    party
        .affiliation
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case("internal"))
}

fn deterministic_person_id(vault_id: &str, canonical_email: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("gong:person:{vault_id}:{canonical_email}").as_bytes(),
    )
    .to_string()
}

fn deterministic_account_person_id(vault_id: &str, account_id: &str, person_id: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("gong:account-person:{vault_id}:{account_id}:{person_id}").as_bytes(),
    )
    .to_string()
}

fn deterministic_session_person_id(vault_id: &str, session_id: &str, person_id: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("gong:session-person:{vault_id}:{session_id}:{person_id}").as_bytes(),
    )
    .to_string()
}

async fn upsert_gong_party_person(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    account_id: Option<&str>,
    session_id: &str,
    calendar_event_id: Option<&str>,
    importer_email: &str,
    party: &GongParty,
    created_at: i64,
    updated_at: i64,
) -> Result<(), IntegrationError> {
    let Some(canonical_email) = normalize_party_email(party.email_address.as_deref()) else {
        return Ok(());
    };
    let name = normalized_non_empty(party.name.as_deref());
    let title = normalized_non_empty(party.title.as_deref());
    let email_derived_name = infer_display_name_from_email(&canonical_email);
    let is_internal = party_is_internal(party);
    let internal_user_email = if is_internal {
        Some(canonical_email.as_str())
    } else {
        None
    };

    let person_id = sqlx::query_scalar::<_, String>(
        "SELECT id
         FROM vault_people
         WHERE vault_id = $1 AND lower(canonical_email) = $2 AND deleted = false
         ORDER BY updated_at DESC, created_at DESC, id ASC
         LIMIT 1",
    )
    .bind(vault_id)
    .bind(&canonical_email)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or_else(|| deterministic_person_id(vault_id, &canonical_email));

    sqlx::query(
        "INSERT INTO vault_people
            (id, vault_id, canonical_email, name, title, is_internal,
             internal_user_email, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
         ON CONFLICT (id, vault_id) DO UPDATE SET
            canonical_email = EXCLUDED.canonical_email,
            name = CASE
                WHEN EXCLUDED.name IS NULL THEN vault_people.name
                WHEN vault_people.name IS NULL OR trim(vault_people.name) = '' THEN EXCLUDED.name
                WHEN lower(trim(vault_people.name)) = lower(EXCLUDED.canonical_email) THEN EXCLUDED.name
                WHEN $10::text IS NOT NULL AND lower(trim(vault_people.name)) = lower($10::text) THEN EXCLUDED.name
                ELSE vault_people.name
            END,
            title = COALESCE(EXCLUDED.title, vault_people.title),
            is_internal = EXCLUDED.is_internal OR vault_people.is_internal,
            internal_user_email = COALESCE(EXCLUDED.internal_user_email, vault_people.internal_user_email),
            updated_at = GREATEST(EXCLUDED.updated_at, vault_people.updated_at),
            deleted = false
         WHERE EXCLUDED.updated_at >= vault_people.updated_at",
    )
    .bind(&person_id)
    .bind(vault_id)
    .bind(&canonical_email)
    .bind(name.as_deref())
    .bind(title.as_deref())
    .bind(is_internal)
    .bind(internal_user_email)
    .bind(created_at)
    .bind(updated_at)
    .bind(email_derived_name.as_deref())
    .execute(&mut **tx)
    .await?;

    let session_person_id = sqlx::query_scalar::<_, String>(
        "SELECT id
         FROM vault_session_people
         WHERE vault_id = $1 AND session_id = $2 AND person_id = $3
         ORDER BY deleted ASC, updated_at DESC
         LIMIT 1",
    )
    .bind(vault_id)
    .bind(session_id)
    .bind(&person_id)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or_else(|| deterministic_session_person_id(vault_id, session_id, &person_id));
    let is_self = canonical_email.eq_ignore_ascii_case(importer_email);
    sqlx::query(
        "INSERT INTO vault_session_people
            (id, vault_id, session_id, person_id, response_status, is_self,
             attendees_omitted, source_event_id, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, NULL, $5, false, $6, $7, $8, false)
         ON CONFLICT (id, vault_id) DO UPDATE SET
            is_self = EXCLUDED.is_self OR vault_session_people.is_self,
            source_event_id = COALESCE(EXCLUDED.source_event_id, vault_session_people.source_event_id),
            updated_at = GREATEST(EXCLUDED.updated_at, vault_session_people.updated_at),
            deleted = false
         WHERE EXCLUDED.updated_at >= vault_session_people.updated_at",
    )
    .bind(&session_person_id)
    .bind(vault_id)
    .bind(session_id)
    .bind(&person_id)
    .bind(is_self)
    .bind(calendar_event_id)
    .bind(created_at)
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;

    if let Some(account_id) = account_id {
        let account_person_id = sqlx::query_scalar::<_, String>(
            "SELECT id
             FROM vault_account_people
             WHERE vault_id = $1 AND account_id = $2 AND person_id = $3
             ORDER BY deleted ASC, updated_at DESC
             LIMIT 1",
        )
        .bind(vault_id)
        .bind(account_id)
        .bind(&person_id)
        .fetch_optional(&mut **tx)
        .await?
        .unwrap_or_else(|| deterministic_account_person_id(vault_id, account_id, &person_id));
        sqlx::query(
            "INSERT INTO vault_account_people
                (id, vault_id, account_id, person_id, override_role,
                 created_at, updated_at, deleted)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, false)
             ON CONFLICT (id, vault_id) DO UPDATE SET
                updated_at = GREATEST(EXCLUDED.updated_at, vault_account_people.updated_at),
                deleted = false
             WHERE EXCLUDED.updated_at >= vault_account_people.updated_at",
        )
        .bind(&account_person_id)
        .bind(vault_id)
        .bind(account_id)
        .bind(&person_id)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut **tx)
        .await?;
    }

    Ok(())
}

async fn upsert_gong_party_people(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    account_id: Option<&str>,
    session_id: &str,
    calendar_event_id: Option<&str>,
    importer_email: &str,
    call: &GongCall,
    created_at: i64,
    updated_at: i64,
) -> Result<(), IntegrationError> {
    let mut seen_emails = HashSet::new();
    for party in &call.parties {
        let Some(canonical_email) = normalize_party_email(party.email_address.as_deref()) else {
            continue;
        };
        if !seen_emails.insert(canonical_email) {
            continue;
        }
        upsert_gong_party_person(
            tx,
            vault_id,
            account_id,
            session_id,
            calendar_event_id,
            importer_email,
            party,
            created_at,
            updated_at,
        )
        .await?;
    }
    Ok(())
}

async fn next_vault_write_version(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    wall_clock: i64,
) -> Result<i64, IntegrationError> {
    Ok(sqlx::query_scalar(
        "SELECT GREATEST(
            $2,
            COALESCE((
                SELECT MAX(version) FROM (
                    SELECT updated_at AS version FROM vault_accounts WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_account_notes WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_account_comments WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_account_tasks WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_sessions WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_session_notes WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_transcriptions WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_pinned_resources WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_talk_tracks WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_people WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_account_people WHERE vault_id = $1
                    UNION ALL SELECT updated_at FROM vault_session_people WHERE vault_id = $1
                ) versions
            ), 0) + 1
         )",
    )
    .bind(vault_id)
    .bind(wall_clock)
    .fetch_one(&mut **tx)
    .await?)
}

async fn import_call_to_session(
    state: &AuthState,
    vault_id: &str,
    importer_email: &str,
    session: &SelectedSession,
    call: &GongCall,
    transcript: &GongCallTranscript,
) -> Result<ImportedCall, IntegrationError> {
    let started = parse_datetime(&call.metadata.started)
        .ok_or_else(|| IntegrationError::unavailable("Gong returned an invalid call start"))?;
    let started_at = started.timestamp();
    let imported_at = Utc::now().timestamp();
    let mut tx = state.db.get_pool().begin().await?;
    let updated_at = next_vault_write_version(&mut tx, vault_id, imported_at).await?;
    let mut account_id = session.account_id.clone();
    let mut account_matched = false;

    if account_id.is_none() {
        account_id = match_account(&mut tx, vault_id, call).await?;
        if let Some(matched_account_id) = &account_id {
            let updated = sqlx::query(
                "UPDATE vault_sessions SET account_id = $3, updated_at = $4
                 WHERE id = $1 AND vault_id = $2 AND account_id IS NULL AND deleted = false",
            )
            .bind(&session.id)
            .bind(vault_id)
            .bind(matched_account_id)
            .bind(updated_at)
            .execute(&mut *tx)
            .await?;
            account_matched = updated.rows_affected() > 0;
        }
    }

    upsert_gong_party_people(
        &mut tx,
        vault_id,
        account_id.as_deref(),
        &session.id,
        (!session.calendar_event_id.trim().is_empty())
            .then_some(session.calendar_event_id.as_str()),
        importer_email,
        call,
        imported_at,
        updated_at,
    )
    .await?;

    let transcript_bytes = serde_json::to_vec(transcript).map_err(|error| {
        IntegrationError::internal(format!("Failed to hash transcript: {error}"))
    })?;
    let transcript_hash = hex::encode(Sha256::digest(transcript_bytes));
    sqlx::query(
        "INSERT INTO gong_calls
            (vault_id, gong_call_id, session_id, account_id, gong_url, title,
             started_at, duration, calendar_event_id, imported_by, transcript_hash,
             transcript_segment_count, last_imported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (vault_id, gong_call_id) DO UPDATE SET
            session_id = EXCLUDED.session_id,
            account_id = EXCLUDED.account_id,
            gong_url = EXCLUDED.gong_url,
            title = EXCLUDED.title,
            started_at = EXCLUDED.started_at,
            duration = EXCLUDED.duration,
            calendar_event_id = EXCLUDED.calendar_event_id,
            imported_by = EXCLUDED.imported_by,
            transcript_hash = EXCLUDED.transcript_hash,
            transcript_segment_count = EXCLUDED.transcript_segment_count,
            last_imported_at = EXCLUDED.last_imported_at",
    )
    .bind(vault_id)
    .bind(&call.metadata.id)
    .bind(&session.id)
    .bind(&account_id)
    .bind(call.metadata.url.as_deref())
    .bind(call.metadata.title.as_deref())
    .bind(started_at)
    .bind(call.metadata.duration)
    .bind(call.metadata.calendar_event_id.as_deref())
    .bind(importer_email)
    .bind(transcript_hash)
    .bind(transcript.transcript.len() as i64)
    .bind(imported_at)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "UPDATE vault_transcriptions SET deleted = true, updated_at = $3
         WHERE vault_id = $1
           AND id IN (
               SELECT transcription_id FROM gong_transcript_segments
               WHERE vault_id = $1 AND gong_call_id = $2
           )",
    )
    .bind(vault_id)
    .bind(&call.metadata.id)
    .bind(updated_at)
    .execute(&mut *tx)
    .await?;

    let speakers = speaker_names(call);
    let mut transcription_ids = Vec::new();
    let mut transcript_speakers = Vec::new();
    let mut transcript_contents = Vec::new();
    let mut transcript_timestamps = Vec::new();
    for (index, monologue) in transcript.transcript.iter().enumerate() {
        let content = monologue
            .sentences
            .iter()
            .map(|sentence| sentence.text.trim())
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if content.is_empty() {
            continue;
        }

        let transcription_id = deterministic_transcript_id(&call.metadata.id, index);
        let speaker = speakers
            .get(&monologue.speaker_id)
            .cloned()
            .unwrap_or_else(|| format!("Speaker {}", monologue.speaker_id));
        let offset_seconds = monologue
            .sentences
            .first()
            .map(|sentence| sentence.start.max(0) / 1000)
            .unwrap_or(0);
        let timestamp = started_at.saturating_add(offset_seconds);
        transcription_ids.push(transcription_id);
        transcript_speakers.push(speaker);
        transcript_contents.push(content);
        transcript_timestamps.push(timestamp);
    }

    if !transcription_ids.is_empty() {
        sqlx::query(
            "INSERT INTO vault_transcriptions
                (id, owner_email, vault_id, session_id, speaker, content,
                 timestamp, updated_at, deleted)
             SELECT rows.transcription_id, $1, $2, $3, rows.speaker,
                    rows.content, rows.transcript_timestamp, $4, false
             FROM UNNEST($5::text[], $6::text[], $7::text[], $8::bigint[])
                  AS rows(transcription_id, speaker, content, transcript_timestamp)
             ON CONFLICT (id, vault_id) WHERE vault_id IS NOT NULL DO UPDATE SET
                session_id = EXCLUDED.session_id,
                speaker = EXCLUDED.speaker,
                content = EXCLUDED.content,
                timestamp = EXCLUDED.timestamp,
                updated_at = EXCLUDED.updated_at,
                deleted = false",
        )
        .bind(importer_email)
        .bind(vault_id)
        .bind(&session.id)
        .bind(updated_at)
        .bind(&transcription_ids)
        .bind(&transcript_speakers)
        .bind(&transcript_contents)
        .bind(&transcript_timestamps)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO gong_transcript_segments
                (vault_id, gong_call_id, transcription_id)
             SELECT $1, $2, transcription_id
             FROM UNNEST($3::text[]) AS rows(transcription_id)
             ON CONFLICT DO NOTHING",
        )
        .bind(vault_id)
        .bind(&call.metadata.id)
        .bind(&transcription_ids)
        .execute(&mut *tx)
        .await?;
    }
    let segment_count = transcription_ids.len();
    sqlx::query(
        "UPDATE gong_calls SET transcript_segment_count = $3
         WHERE vault_id = $1 AND gong_call_id = $2",
    )
    .bind(vault_id)
    .bind(&call.metadata.id)
    .bind(segment_count as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    Ok(ImportedCall {
        account_matched,
        transcript_segments: segment_count,
    })
}

async fn update_sync_state(
    state: &AuthState,
    vault_id: &str,
    status: &str,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    calls_imported: usize,
    error: Option<&str>,
) {
    let now = Utc::now().timestamp();
    if let Err(db_error) = sqlx::query(
        "INSERT INTO gong_sync_state
            (vault_id, status, last_synced_from, last_synced_to, started_at,
             completed_at, last_error, calls_imported, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $5)
         ON CONFLICT (vault_id) DO UPDATE SET
            status = EXCLUDED.status,
            last_synced_from = EXCLUDED.last_synced_from,
            last_synced_to = EXCLUDED.last_synced_to,
            completed_at = EXCLUDED.completed_at,
            last_error = EXCLUDED.last_error,
            calls_imported = gong_sync_state.calls_imported + EXCLUDED.calls_imported,
            updated_at = EXCLUDED.updated_at",
    )
    .bind(vault_id)
    .bind(status)
    .bind(from.timestamp())
    .bind(to.timestamp())
    .bind(now)
    .bind(error)
    .bind(calls_imported as i64)
    .execute(state.db.get_pool())
    .await
    {
        warn!(error = %db_error, vault_id, "Failed to update Gong import status");
    }
}

async fn populate_blank_session_duration_from_gong(
    state: &AuthState,
    vault_id: &str,
    session: &SelectedSession,
) -> Result<(), IntegrationError> {
    let stored_calls: Vec<(Option<String>, Option<i64>)> = sqlx::query_as(
        "SELECT calendar_event_id, duration
         FROM gong_calls
         WHERE vault_id = $1 AND session_id = $2",
    )
    .bind(vault_id)
    .bind(&session.id)
    .fetch_all(state.db.get_pool())
    .await?;
    let gong_duration = stored_calls
        .into_iter()
        .filter(|(event_id, _)| {
            event_id.as_deref().is_some_and(|event_id| {
                calendar_event_ids_match(&session.calendar_event_id, event_id)
            })
        })
        .filter_map(|(_, duration)| duration.filter(|duration| *duration > 0))
        .fold(0_i64, i64::saturating_add);
    if gong_duration <= 0 {
        return Ok(());
    }

    let mut tx = state.db.get_pool().begin().await?;
    let current_metadata: Option<Option<String>> = sqlx::query_scalar(
        "SELECT metadata
         FROM vault_sessions
         WHERE vault_id = $1
           AND id = $2
           AND deleted = false
           AND COALESCE(total_duration, 0) <= 0
         ORDER BY updated_at DESC
         LIMIT 1
         FOR UPDATE",
    )
    .bind(vault_id)
    .bind(&session.id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(current_metadata) = current_metadata else {
        tx.rollback().await?;
        return Ok(());
    };
    let mut metadata = current_metadata
        .as_deref()
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if let Some(object) = metadata.as_object_mut() {
        object.insert(
            "durationSource".to_string(),
            Value::String(GONG_DURATION_SOURCE.to_string()),
        );
    }
    let metadata = serde_json::to_string(&metadata).map_err(|error| {
        IntegrationError::internal(format!(
            "Failed to record Gong duration provenance: {error}"
        ))
    })?;
    let updated_at = next_vault_write_version(&mut tx, vault_id, Utc::now().timestamp()).await?;
    sqlx::query(
        "UPDATE vault_sessions
         SET total_duration = $3, metadata = $4, updated_at = $5
         WHERE vault_id = $1
           AND id = $2
           AND deleted = false
           AND COALESCE(total_duration, 0) <= 0",
    )
    .bind(vault_id)
    .bind(&session.id)
    .bind(gong_duration)
    .bind(metadata)
    .bind(updated_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn cached_import_response(
    state: &AuthState,
    vault_id: &str,
    session: &SelectedSession,
) -> Result<Option<ImportSessionResponse>, IntegrationError> {
    let cached_calls: Vec<(Option<String>, String, i64)> = sqlx::query_as(
        "SELECT c.calendar_event_id, c.gong_call_id, COUNT(DISTINCT t.id)
         FROM gong_calls c
         JOIN gong_transcript_segments s
           ON s.vault_id = c.vault_id
          AND s.gong_call_id = c.gong_call_id
         JOIN vault_transcriptions t
           ON t.vault_id = s.vault_id
          AND t.id = s.transcription_id
          AND t.deleted = false
         WHERE c.vault_id = $1
           AND c.session_id = $2
         GROUP BY c.calendar_event_id, c.gong_call_id",
    )
    .bind(vault_id)
    .bind(&session.id)
    .fetch_all(state.db.get_pool())
    .await?;
    let (call_count, segment_count) = cached_calls
        .into_iter()
        .filter(|(event_id, _, _)| {
            event_id.as_deref().is_some_and(|event_id| {
                calendar_event_ids_match(&session.calendar_event_id, event_id)
            })
        })
        .fold((0_i64, 0_i64), |(calls, segments), (_, _, count)| {
            (calls + 1, segments.saturating_add(count))
        });
    if call_count == 0 || segment_count == 0 {
        return Ok(None);
    }
    populate_blank_session_duration_from_gong(state, vault_id, session).await?;
    Ok(Some(ImportSessionResponse {
        vault_id: vault_id.to_string(),
        session_id: session.id.clone(),
        calendar_event_id: session.calendar_event_id.clone(),
        matched_calls: call_count as usize,
        imported_calls: call_count as usize,
        missing_transcripts: 0,
        transcript_segments_upserted: segment_count as usize,
        account_matched: false,
        cached: true,
    }))
}

#[utoipa::path(
    post,
    path = "/import-session",
    operation_id = "product_post_integrations_gong_import_session",
    summary = "Import gong session",
    request_body = ImportSessionRequest,
    responses((status = 200, description = "Success", body = ImportSessionResponse))
)]
async fn import_gong_session(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<ImportSessionRequest>,
) -> Result<Json<ImportSessionResponse>, IntegrationError> {
    let vault_id = request.vault_id.trim();
    let session_id = request.session_id.trim();
    if vault_id.is_empty() || session_id.is_empty() {
        return Err(IntegrationError::bad_request(
            "vaultId and sessionId are required",
        ));
    }
    require_vault_access(&state, &user, vault_id, true).await?;
    let session = load_selected_session(&state, vault_id, session_id).await?;
    if !request.force_refresh {
        if let Some(cached) = cached_import_response(&state, vault_id, &session).await? {
            return Ok(Json(cached));
        }
    }
    let (from, to) = search_window(&session);
    let config = load_gong_config(&state, vault_id, true).await?;
    let result: Result<ImportSessionResponse, IntegrationError> = async {
        let client = GongClient::new(config)?;
        let calls = client.fetch_calls(from, to).await?;
        let matching_calls: Vec<GongCall> = calls
            .into_iter()
            .filter(|call| {
                call.metadata
                    .calendar_event_id
                    .as_deref()
                    .is_some_and(|event_id| {
                        calendar_event_ids_match(&session.calendar_event_id, event_id)
                    })
            })
            .collect();
        if matching_calls.is_empty() {
            return Err(IntegrationError::not_found(
                "No Gong call matched this meeting's calendar event ID",
            ));
        }

        let call_ids: Vec<String> = matching_calls
            .iter()
            .map(|call| call.metadata.id.clone())
            .collect();
        let mut transcripts = client.fetch_transcripts(&call_ids, from, to).await?;
        let mut imported_calls = 0usize;
        let mut transcript_segments = 0usize;
        let mut account_matched = false;
        for call in &matching_calls {
            let Some(transcript) = transcripts.remove(&call.metadata.id) else {
                continue;
            };
            let imported =
                import_call_to_session(&state, vault_id, &user.email, &session, call, &transcript)
                    .await?;
            imported_calls += 1;
            transcript_segments += imported.transcript_segments;
            account_matched |= imported.account_matched;
        }
        populate_blank_session_duration_from_gong(&state, vault_id, &session).await?;

        Ok(ImportSessionResponse {
            vault_id: vault_id.to_string(),
            session_id: session.id.clone(),
            calendar_event_id: session.calendar_event_id.clone(),
            matched_calls: matching_calls.len(),
            imported_calls,
            missing_transcripts: matching_calls.len().saturating_sub(imported_calls),
            transcript_segments_upserted: transcript_segments,
            account_matched,
            cached: false,
        })
    }
    .await;

    match result {
        Ok(response) => {
            update_sync_state(
                &state,
                vault_id,
                "succeeded",
                from,
                to,
                response.imported_calls,
                None,
            )
            .await;
            info!(
                vault_id,
                session_id,
                calendar_event_id = %session.calendar_event_id,
                calls = response.imported_calls,
                segments = response.transcript_segments_upserted,
                "Imported Gong transcript for selected Ida session"
            );
            Ok(Json(response))
        }
        Err(error) => {
            update_sync_state(
                &state,
                vault_id,
                "failed",
                from,
                to,
                0,
                Some(&error.message),
            )
            .await;
            Err(error)
        }
    }
}

#[utoipa::path(
    post,
    path = "/import-account",
    operation_id = "product_post_integrations_gong_import_account",
    summary = "Import gong account",
    request_body = ImportAccountRequest,
    responses((status = 200, description = "Success", body = ImportAccountResponse))
)]
async fn import_gong_account(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<ImportAccountRequest>,
) -> Result<Json<ImportAccountResponse>, IntegrationError> {
    let import_started = Instant::now();
    let vault_id = request.vault_id.trim();
    let account_id = request.account_id.trim();
    if vault_id.is_empty() || account_id.is_empty() {
        return Err(IntegrationError::bad_request(
            "vaultId and accountId are required",
        ));
    }
    require_vault_access(&state, &user, vault_id, true).await?;

    let account_domain: Option<Option<String>> = sqlx::query_scalar(
        "SELECT domain
         FROM vault_accounts
         WHERE vault_id = $1 AND id = $2 AND deleted = false
         ORDER BY updated_at DESC
         LIMIT 1",
    )
    .bind(vault_id)
    .bind(account_id)
    .fetch_optional(state.db.get_pool())
    .await?;
    let account_domain = account_domain.flatten().ok_or_else(|| {
        IntegrationError::bad_request("This account needs a domain before importing from Gong")
    })?;
    let account_domains = parse_account_domains(&account_domain);
    if account_domains.is_empty() {
        return Err(IntegrationError::bad_request(
            "This account needs a valid domain before importing from Gong",
        ));
    }

    let lookback_days = request
        .lookback_days
        .unwrap_or(ACCOUNT_IMPORT_DEFAULT_LOOKBACK_DAYS)
        .clamp(1, ACCOUNT_IMPORT_MAX_LOOKBACK_DAYS);
    let to = Utc::now();
    let from = to - ChronoDuration::days(lookback_days);
    let config = load_gong_config(&state, vault_id, true).await?;
    let client = GongClient::new(config)?;
    info!(
        vault_id,
        account_id, lookback_days, "Starting Gong account call discovery"
    );
    let discovery_started = Instant::now();
    let discovery = tokio::time::timeout(
        Duration::from_secs(ACCOUNT_DISCOVERY_TIMEOUT_SECONDS),
        client.fetch_account_calls(
            state.db.get_pool(),
            vault_id,
            from,
            to,
            &account_domains,
            request.force_refresh,
        ),
    )
    .await
    .map_err(|_| {
        IntegrationError::unavailable(format!(
            "Gong account discovery timed out after {ACCOUNT_DISCOVERY_TIMEOUT_SECONDS} seconds"
        ))
    })??;
    let scanned_calls = discovery.scanned_calls;
    let matching_calls = discovery.matching_calls;
    let matched_calls = matching_calls.len();
    info!(
        vault_id,
        account_id,
        scanned_calls,
        matched_calls,
        elapsed_ms = discovery_started.elapsed().as_millis() as u64,
        "Finished Gong account call discovery"
    );

    let mut resolved_calls = Vec::with_capacity(matched_calls);
    let mut created_sessions = 0usize;
    let mut linked_sessions = 0usize;
    let mut account_conflicts = 0usize;
    for call in matching_calls {
        let Some(resolved) =
            resolve_account_call_session(&state, vault_id, account_id, &user.email, &call).await?
        else {
            account_conflicts += 1;
            continue;
        };
        if resolved.created {
            created_sessions += 1;
        } else {
            linked_sessions += 1;
        }
        upsert_discovered_gong_call(
            &state,
            vault_id,
            account_id,
            &user.email,
            &resolved.session.id,
            &call,
        )
        .await?;
        resolved_calls.push((call, resolved.session));
    }

    let call_ids: Vec<String> = resolved_calls
        .iter()
        .map(|(call, _)| call.metadata.id.clone())
        .collect();
    let cached_call_ids: HashSet<String> = if request.force_refresh || call_ids.is_empty() {
        HashSet::new()
    } else {
        sqlx::query_scalar::<_, String>(
            "SELECT DISTINCT c.gong_call_id
             FROM gong_calls c
             JOIN gong_transcript_segments s
               ON s.vault_id = c.vault_id AND s.gong_call_id = c.gong_call_id
             JOIN vault_transcriptions t
               ON t.vault_id = s.vault_id
              AND t.id = s.transcription_id
              AND t.deleted = false
             WHERE c.vault_id = $1 AND c.gong_call_id = ANY($2)",
        )
        .bind(vault_id)
        .bind(&call_ids)
        .fetch_all(state.db.get_pool())
        .await?
        .into_iter()
        .collect()
    };
    let missing_call_ids: Vec<String> = call_ids
        .iter()
        .filter(|call_id| !cached_call_ids.contains(call_id.as_str()))
        .cloned()
        .collect();
    let mut transcripts = HashMap::new();
    for call_id_batch in missing_call_ids.chunks(TRANSCRIPT_CALL_ID_BATCH_SIZE) {
        let batch = tokio::time::timeout(
            Duration::from_secs(ACCOUNT_TRANSCRIPT_TIMEOUT_SECONDS),
            client.fetch_transcripts(call_id_batch, from, to),
        )
        .await
        .map_err(|_| {
            IntegrationError::unavailable(format!(
                "Gong transcript import timed out after {ACCOUNT_TRANSCRIPT_TIMEOUT_SECONDS} seconds"
            ))
        })??;
        transcripts.extend(batch);
    }

    let mut imported_transcripts = 0usize;
    let mut missing_transcripts = 0usize;
    let mut transcript_segments_upserted = 0usize;
    for (call, session) in &resolved_calls {
        if cached_call_ids.contains(&call.metadata.id) {
            continue;
        }
        let Some(transcript) = transcripts.remove(&call.metadata.id) else {
            missing_transcripts += 1;
            continue;
        };
        let imported =
            import_call_to_session(&state, vault_id, &user.email, session, call, &transcript)
                .await?;
        imported_transcripts += 1;
        transcript_segments_upserted += imported.transcript_segments;
    }

    update_sync_state(
        &state,
        vault_id,
        "succeeded",
        from,
        to,
        imported_transcripts,
        None,
    )
    .await;
    info!(
        vault_id,
        account_id,
        scanned_calls,
        matched_calls,
        created_sessions,
        imported_transcripts,
        elapsed_ms = import_started.elapsed().as_millis() as u64,
        "Imported account context from Gong"
    );

    Ok(Json(ImportAccountResponse {
        vault_id: vault_id.to_string(),
        account_id: account_id.to_string(),
        lookback_days,
        scanned_calls,
        matched_calls,
        created_sessions,
        linked_sessions,
        imported_transcripts,
        cached_transcripts: cached_call_ids.len(),
        missing_transcripts,
        transcript_segments_upserted,
        account_conflicts,
    }))
}

#[utoipa::path(
    get,
    path = "/status",
    operation_id = "product_get_integrations_gong_status",
    summary = "Gong status",
    params(StatusQuery),
    responses((status = 200, description = "Success", body = StatusResponse))
)]
async fn gong_status(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<StatusQuery>,
) -> Result<Json<StatusResponse>, IntegrationError> {
    let vault_id = query.vault_id.trim();
    if vault_id.is_empty() {
        return Err(IntegrationError::bad_request("vaultId is required"));
    }
    require_vault_access(&state, &user, vault_id, false).await?;
    let can_manage = state
        .db
        .can_admin_vault(vault_id, &user.email)
        .await
        .unwrap_or(false);
    type IntegrationStatusRow = (
        String,
        String,
        Option<String>,
        Option<String>,
        bool,
        Option<i64>,
        Option<bool>,
        Option<String>,
    );
    let integration: Option<IntegrationStatusRow> = sqlx::query_as(
        "SELECT auth_type, api_base_url, gong_workspace_id, access_key_last_four,
                enabled, last_tested_at, last_test_succeeded, last_test_error
         FROM gong_integrations WHERE vault_id = $1",
    )
    .bind(vault_id)
    .fetch_optional(state.db.get_pool())
    .await?;
    type StatusRow = (String, Option<i64>, Option<String>, i64);
    let row: Option<StatusRow> = sqlx::query_as(
        "SELECT status, completed_at, last_error, calls_imported
         FROM gong_sync_state WHERE vault_id = $1",
    )
    .bind(vault_id)
    .fetch_optional(state.db.get_pool())
    .await?;
    let (status, completed_at, last_error, calls_imported) =
        row.unwrap_or_else(|| ("idle".to_string(), None, None, 0));
    let configured = integration.is_some();
    let (
        auth_type,
        api_base_url,
        gong_workspace_id,
        access_key_last_four,
        enabled,
        last_tested_at,
        last_test_succeeded,
        last_test_error,
    ) = integration
        .map(
            |(
                auth_type,
                api_base_url,
                gong_workspace_id,
                access_key_last_four,
                enabled,
                last_tested_at,
                last_test_succeeded,
                last_test_error,
            )| {
                (
                    Some(auth_type),
                    Some(api_base_url),
                    gong_workspace_id,
                    access_key_last_four,
                    enabled,
                    last_tested_at,
                    last_test_succeeded,
                    if can_manage { last_test_error } else { None },
                )
            },
        )
        .unwrap_or((None, None, None, None, false, None, None, None));

    Ok(Json(StatusResponse {
        configured,
        enabled,
        vault_id: vault_id.to_string(),
        auth_type,
        oauth_available: gong_oauth_available(),
        api_base_url,
        gong_workspace_id,
        access_key_last_four,
        can_manage,
        status,
        completed_at: timestamp_to_datetime(completed_at),
        last_error,
        calls_imported,
        last_tested_at: timestamp_to_datetime(last_tested_at),
        last_test_succeeded,
        last_test_error,
    }))
}

fn normalize_api_base_url(value: &str) -> Result<String, IntegrationError> {
    let parsed = reqwest::Url::parse(value.trim())
        .map_err(|_| IntegrationError::bad_request("Gong API base URL is not valid"))?;
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if parsed.scheme() != "https"
        || !(host == "api.gong.io" || host.ends_with(".api.gong.io"))
        || parsed.username() != ""
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return Err(IntegrationError::bad_request(
            "Gong API base URL must be an HTTPS gong.io API hostname",
        ));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

fn oauth_state_hash(state: &str) -> String {
    hex::encode(Sha256::digest(state.as_bytes()))
}

fn oauth_callback_page(success: bool, detail: &str) -> Response {
    let (title, color) = if success {
        ("Gong connected", "#22c55e")
    } else {
        ("Gong connection failed", "#ef4444")
    };
    let safe_detail = match detail {
        "denied" => "Gong authorization was cancelled. You can close this window and try again.",
        "expired" => "This authorization link is invalid or expired. Close this window and start again from Ida.",
        "config" => "Ida's Gong OAuth app is not configured correctly. Contact your Ida administrator.",
        "exchange" => "Gong could not complete the connection. Close this window and try again.",
        _ if success => "Return to Ida to start importing transcripts on demand.",
        _ => "The connection could not be completed. Close this window and try again.",
    };
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title}</title></head><body style=\"margin:0;background:#111827;color:#f9fafb;font-family:ui-sans-serif,system-ui;display:grid;min-height:100vh;place-items:center\"><main style=\"max-width:520px;padding:40px;text-align:center\"><div style=\"width:48px;height:48px;border-radius:999px;background:{color};margin:0 auto 20px\"></div><h1 style=\"font-size:24px;margin:0 0 12px\">{title}</h1><p style=\"color:#9ca3af;line-height:1.6;margin:0 0 24px\">{safe_detail}</p><button onclick=\"window.close()\" style=\"border:0;border-radius:8px;padding:10px 16px;font-weight:600;cursor:pointer\">Close window</button></main></body></html>"
    );
    Html(html).into_response()
}

#[utoipa::path(
    post,
    path = "/oauth/start",
    operation_id = "product_post_integrations_gong_oauth_start",
    summary = "Start gong oauth",
    request_body = OAuthStartRequest,
    responses((status = 200, description = "Success", body = OAuthStartResponse))
)]
async fn start_gong_oauth(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<OAuthStartRequest>,
) -> Result<Json<OAuthStartResponse>, IntegrationError> {
    let vault_id = request.vault_id.trim();
    if vault_id.is_empty() {
        return Err(IntegrationError::bad_request("vaultId is required"));
    }
    require_vault_admin(&state, &user, vault_id).await?;
    let (client_id, _, redirect_uri) = gong_oauth_config()?;
    // Ensure encryption is ready before sending an admin out to Gong.
    CredentialCipher::from_env()?;

    let mut state_bytes = [0u8; 32];
    OsRng.fill_bytes(&mut state_bytes);
    let raw_state = URL_SAFE_NO_PAD.encode(state_bytes);
    let state_hash = oauth_state_hash(&raw_state);
    let now = Utc::now();
    let expires_at = now + ChronoDuration::minutes(OAUTH_STATE_TTL_MINUTES);
    let mut transaction = state.db.get_pool().begin().await?;
    sqlx::query("DELETE FROM gong_oauth_states WHERE expires_at < $1")
        .bind(now.timestamp())
        .execute(&mut *transaction)
        .await?;
    sqlx::query(
        "INSERT INTO gong_oauth_states
            (state_hash, vault_id, initiated_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(state_hash)
    .bind(vault_id)
    .bind(&user.email)
    .bind(now.timestamp())
    .bind(expires_at.timestamp())
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;

    let mut authorization_url = reqwest::Url::parse(GONG_OAUTH_AUTHORIZE_URL)
        .map_err(|_| IntegrationError::internal("Gong OAuth URL is invalid"))?;
    authorization_url
        .query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("response_type", "code")
        .append_pair("scope", GONG_OAUTH_SCOPES)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("state", &raw_state);

    Ok(Json(OAuthStartResponse {
        authorization_url: authorization_url.to_string(),
        expires_at: format_datetime(expires_at),
    }))
}

async fn gong_oauth_callback(
    State(state): State<std::sync::Arc<AuthState>>,
    Query(query): Query<OAuthCallbackQuery>,
) -> Response {
    let result: Result<(), IntegrationError> = async {
        let raw_state = query
            .state
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| IntegrationError::bad_request("OAuth state is missing"))?;
        let state_hash = oauth_state_hash(raw_state);
        let state_row: Option<(String, String)> = sqlx::query_as(
            "DELETE FROM gong_oauth_states
             WHERE state_hash = $1 AND expires_at >= $2
             RETURNING vault_id, initiated_by",
        )
        .bind(state_hash)
        .bind(Utc::now().timestamp())
        .fetch_optional(state.db.get_pool())
        .await?;
        let (vault_id, initiated_by) = state_row
            .ok_or_else(|| IntegrationError::bad_request("OAuth state is invalid or expired"))?;

        if query.error.is_some() {
            return Err(IntegrationError::bad_request(
                "Gong authorization was cancelled",
            ));
        }
        let code = query
            .code
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| IntegrationError::bad_request("OAuth code is missing"))?;
        let still_admin = state
            .db
            .can_admin_vault(&vault_id, &initiated_by)
            .await
            .map_err(|_| IntegrationError::internal("Failed to verify workspace admin access"))?;
        if !still_admin {
            return Err(IntegrationError::forbidden(
                "Workspace admin access is no longer available",
            ));
        }

        let (client_id, client_secret, redirect_uri) = gong_oauth_config()?;
        let token = request_oauth_token(
            &client_id,
            &client_secret,
            &[
                ("grant_type", "authorization_code".to_string()),
                ("code", code.to_string()),
                ("client_id", client_id.clone()),
                ("redirect_uri", redirect_uri),
            ],
        )
        .await?;
        let api_base_url = normalize_api_base_url(&token.api_base_url_for_customer)?;
        let proposed_config =
            GongConfig::oauth(token.access_token.clone(), api_base_url.clone(), None)?;
        GongClient::new(proposed_config)?.test_connection().await?;

        let cipher = CredentialCipher::from_env()?;
        let access_token_ciphertext =
            cipher.encrypt(&vault_id, "oauth_access_token", &token.access_token)?;
        let refresh_token_ciphertext =
            cipher.encrypt(&vault_id, "oauth_refresh_token", &token.refresh_token)?;
        let now = Utc::now().timestamp();
        let expires_at = now.saturating_add(token.expires_in);
        sqlx::query(
            "INSERT INTO gong_integrations
                (vault_id, auth_type, access_key_ciphertext,
                 access_key_secret_ciphertext, access_key_last_four,
                 oauth_access_token_ciphertext, oauth_refresh_token_ciphertext,
                 oauth_access_token_expires_at, oauth_scope, api_base_url,
                 gong_workspace_id, enabled, configured_by, created_at,
                 updated_at, last_tested_at, last_test_succeeded, last_test_error)
             VALUES ($1, 'oauth', NULL, NULL, NULL, $2, $3, $4, $5, $6,
                     NULL, true, $7, $8, $8, $8, true, NULL)
             ON CONFLICT (vault_id) DO UPDATE SET
                auth_type = 'oauth',
                discovery_generation = EXCLUDED.discovery_generation,
                access_key_ciphertext = NULL,
                access_key_secret_ciphertext = NULL,
                access_key_last_four = NULL,
                oauth_access_token_ciphertext = EXCLUDED.oauth_access_token_ciphertext,
                oauth_refresh_token_ciphertext = EXCLUDED.oauth_refresh_token_ciphertext,
                oauth_access_token_expires_at = EXCLUDED.oauth_access_token_expires_at,
                oauth_scope = EXCLUDED.oauth_scope,
                api_base_url = EXCLUDED.api_base_url,
                enabled = true,
                configured_by = EXCLUDED.configured_by,
                updated_at = EXCLUDED.updated_at,
                last_tested_at = EXCLUDED.last_tested_at,
                last_test_succeeded = true,
                last_test_error = NULL",
        )
        .bind(&vault_id)
        .bind(access_token_ciphertext)
        .bind(refresh_token_ciphertext)
        .bind(expires_at)
        .bind(token.scope.as_deref())
        .bind(api_base_url)
        .bind(&initiated_by)
        .bind(now)
        .execute(state.db.get_pool())
        .await?;
        info!(vault_id, configured_by = %initiated_by, "Connected Gong with OAuth");
        Ok(())
    }
    .await;

    match result {
        Ok(()) => oauth_callback_page(true, "success"),
        Err(error) => {
            warn!(code = error.code, message = %error.message, "Gong OAuth callback failed");
            let detail = if query.error.is_some() {
                "denied"
            } else if error.message.contains("state") {
                "expired"
            } else if error.message.contains("configured") {
                "config"
            } else {
                "exchange"
            };
            oauth_callback_page(false, detail)
        }
    }
}

#[utoipa::path(
    put,
    path = "/config",
    operation_id = "product_put_integrations_gong_config",
    summary = "Save gong integration",
    request_body = SaveIntegrationRequest,
    responses((status = 200, description = "Success", body = StatusResponse))
)]
async fn save_gong_integration(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<SaveIntegrationRequest>,
) -> Result<Json<StatusResponse>, IntegrationError> {
    let vault_id = request.vault_id.trim();
    if vault_id.is_empty() {
        return Err(IntegrationError::bad_request("vaultId is required"));
    }
    require_vault_admin(&state, &user, vault_id).await?;
    let api_base_url = normalize_api_base_url(&request.api_base_url)?;
    let cipher = CredentialCipher::from_env()?;
    type ExistingManualRow = (
        String,
        Option<Vec<u8>>,
        Option<Vec<u8>>,
        Option<String>,
        i64,
    );
    let existing: Option<ExistingManualRow> = sqlx::query_as(
        "SELECT auth_type, access_key_ciphertext, access_key_secret_ciphertext,
                access_key_last_four, created_at
         FROM gong_integrations WHERE vault_id = $1",
    )
    .bind(vault_id)
    .fetch_optional(state.db.get_pool())
    .await?;

    let access_key_input = request
        .access_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let secret_input = request
        .access_key_secret
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let workspace_id = request
        .gong_workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if existing
        .as_ref()
        .is_some_and(|(auth_type, ..)| auth_type == "oauth")
        && access_key_input.is_none()
        && secret_input.is_none()
    {
        if request.test_connection {
            let config = load_gong_config(&state, vault_id, false).await?;
            GongClient::new(config)?.test_connection().await?;
        }
        let now = Utc::now().timestamp();
        sqlx::query(
            "UPDATE gong_integrations
             SET gong_workspace_id = $2, enabled = $3, updated_at = $4,
                 discovery_generation = gen_random_uuid()::text,
                 last_tested_at = CASE WHEN $5 THEN $4 ELSE last_tested_at END,
                 last_test_succeeded = CASE WHEN $5 THEN true ELSE last_test_succeeded END,
                 last_test_error = CASE WHEN $5 THEN NULL ELSE last_test_error END
             WHERE vault_id = $1 AND auth_type = 'oauth'",
        )
        .bind(vault_id)
        .bind(workspace_id)
        .bind(request.enabled)
        .bind(now)
        .bind(request.test_connection)
        .execute(state.db.get_pool())
        .await?;
        return gong_status(
            State(state),
            user,
            Query(StatusQuery {
                vault_id: vault_id.to_string(),
            }),
        )
        .await;
    }
    let existing_manual = existing
        .as_ref()
        .filter(|(auth_type, ..)| auth_type == "manual");
    if existing_manual.is_none() && (access_key_input.is_none() || secret_input.is_none()) {
        return Err(IntegrationError::bad_request(
            "Access key and access key secret are required",
        ));
    }

    let (access_key_ciphertext, access_key_last_four) = if let Some(access_key) = access_key_input {
        (
            cipher.encrypt(vault_id, "access_key", access_key)?,
            access_key
                .chars()
                .rev()
                .take(4)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>(),
        )
    } else {
        let (_, encrypted, _, last_four, _) = existing_manual
            .ok_or_else(|| IntegrationError::bad_request("Access key is required"))?;
        (
            encrypted
                .clone()
                .ok_or_else(|| IntegrationError::internal("Stored Gong access key is missing"))?,
            last_four
                .clone()
                .ok_or_else(|| IntegrationError::internal("Stored Gong key suffix is missing"))?,
        )
    };
    let access_key_secret_ciphertext = if let Some(secret) = secret_input {
        cipher.encrypt(vault_id, "access_key_secret", secret)?
    } else {
        let (_, _, encrypted, _, _) = existing_manual
            .ok_or_else(|| IntegrationError::bad_request("Access key secret is required"))?;
        encrypted
            .clone()
            .ok_or_else(|| IntegrationError::internal("Stored Gong access key secret is missing"))?
    };
    let access_key_plaintext = if let Some(access_key) = access_key_input {
        access_key.to_string()
    } else {
        cipher.decrypt(vault_id, "access_key", &access_key_ciphertext)?
    };
    let access_key_secret_plaintext = if let Some(secret) = secret_input {
        secret.to_string()
    } else {
        cipher.decrypt(vault_id, "access_key_secret", &access_key_secret_ciphertext)?
    };
    let now = Utc::now().timestamp();
    let created_at = existing
        .as_ref()
        .map(|(_, _, _, _, created_at)| *created_at)
        .unwrap_or(now);
    if request.test_connection {
        let proposed_config = GongConfig::manual(
            access_key_plaintext,
            access_key_secret_plaintext,
            api_base_url.clone(),
            workspace_id.map(str::to_string),
        )?;
        GongClient::new(proposed_config)?.test_connection().await?;
    }
    let last_tested_at = request.test_connection.then_some(now);
    let last_test_succeeded = request.test_connection.then_some(true);
    sqlx::query(
        "INSERT INTO gong_integrations
            (vault_id, auth_type, access_key_ciphertext, access_key_secret_ciphertext,
             access_key_last_four, api_base_url, gong_workspace_id, enabled,
             configured_by, created_at, updated_at, last_tested_at,
             last_test_succeeded, last_test_error)
         VALUES ($1, 'manual', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL)
         ON CONFLICT (vault_id) DO UPDATE SET
            auth_type = 'manual',
            discovery_generation = EXCLUDED.discovery_generation,
            access_key_ciphertext = EXCLUDED.access_key_ciphertext,
            access_key_secret_ciphertext = EXCLUDED.access_key_secret_ciphertext,
            access_key_last_four = EXCLUDED.access_key_last_four,
            oauth_access_token_ciphertext = NULL,
            oauth_refresh_token_ciphertext = NULL,
            oauth_access_token_expires_at = NULL,
            oauth_scope = NULL,
            api_base_url = EXCLUDED.api_base_url,
            gong_workspace_id = EXCLUDED.gong_workspace_id,
            enabled = EXCLUDED.enabled,
            configured_by = EXCLUDED.configured_by,
            updated_at = EXCLUDED.updated_at,
            last_tested_at = EXCLUDED.last_tested_at,
            last_test_succeeded = EXCLUDED.last_test_succeeded,
            last_test_error = NULL",
    )
    .bind(vault_id)
    .bind(access_key_ciphertext)
    .bind(access_key_secret_ciphertext)
    .bind(access_key_last_four)
    .bind(api_base_url)
    .bind(workspace_id)
    .bind(request.enabled)
    .bind(&user.email)
    .bind(created_at)
    .bind(now)
    .bind(last_tested_at)
    .bind(last_test_succeeded)
    .execute(state.db.get_pool())
    .await?;
    gong_status(
        State(state),
        user,
        Query(StatusQuery {
            vault_id: vault_id.to_string(),
        }),
    )
    .await
}

#[utoipa::path(
    post,
    path = "/test",
    operation_id = "product_post_integrations_gong_test",
    summary = "Test gong integration",
    request_body = VaultIntegrationRequest,
    responses((status = 200, description = "Success", body = TestIntegrationResponse))
)]
async fn test_gong_integration(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<VaultIntegrationRequest>,
) -> Result<Json<TestIntegrationResponse>, IntegrationError> {
    let vault_id = request.vault_id.trim();
    if vault_id.is_empty() {
        return Err(IntegrationError::bad_request("vaultId is required"));
    }
    require_vault_admin(&state, &user, vault_id).await?;
    let result = async {
        let config = load_gong_config(&state, vault_id, false).await?;
        GongClient::new(config)?.test_connection().await
    }
    .await;
    let tested_at = Utc::now();
    let (succeeded, error_message) = match &result {
        Ok(()) => (true, None),
        Err(error) => (false, Some(error.message.as_str())),
    };
    sqlx::query(
        "UPDATE gong_integrations
         SET last_tested_at = $2, last_test_succeeded = $3,
             last_test_error = $4, updated_at = $2
         WHERE vault_id = $1",
    )
    .bind(vault_id)
    .bind(tested_at.timestamp())
    .bind(succeeded)
    .bind(error_message)
    .execute(state.db.get_pool())
    .await?;
    result?;
    Ok(Json(TestIntegrationResponse {
        ok: true,
        tested_at: format_datetime(tested_at),
    }))
}

#[utoipa::path(
    delete,
    path = "/config",
    operation_id = "product_delete_integrations_gong_config",
    summary = "Delete gong integration",
    params(StatusQuery),
    responses((status = 204, description = "Integration removed"))
)]
async fn delete_gong_integration(
    State(state): State<std::sync::Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<StatusQuery>,
) -> Result<StatusCode, IntegrationError> {
    let vault_id = query.vault_id.trim();
    if vault_id.is_empty() {
        return Err(IntegrationError::bad_request("vaultId is required"));
    }
    require_vault_admin(&state, &user, vault_id).await?;
    sqlx::query("DELETE FROM gong_integrations WHERE vault_id = $1")
        .bind(vault_id)
        .execute(state.db.get_pool())
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn gong_router() -> Router<std::sync::Arc<AuthState>> {
    Router::new().nest("/api/integrations/gong", product_router())
}

pub fn product_router() -> Router<std::sync::Arc<AuthState>> {
    Router::from(public_api_router()).route("/oauth/callback", get(gong_oauth_callback))
}

/// Public Gong operations. The provider callback remains on the app router.
pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new()
        .routes(routes!(gong_status))
        .routes(routes!(start_gong_oauth))
        .routes(routes!(save_gong_integration, delete_gong_integration))
        .routes(routes!(test_gong_integration))
        .routes(routes!(import_gong_session))
        .routes(routes!(import_gong_account))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;

    fn test_call(event_id: &str, parties: Vec<GongParty>) -> GongCall {
        GongCall {
            metadata: GongCallMetadata {
                id: "123".to_string(),
                url: None,
                title: Some("Demo".to_string()),
                started: "2026-07-23T12:00:00Z".to_string(),
                duration: Some(60),
                calendar_event_id: Some(event_id.to_string()),
            },
            parties,
        }
    }

    #[test]
    fn account_discovery_windows_cover_the_range_without_overlap() {
        let from = parse_datetime("2026-05-01T00:00:00Z").expect("valid start");
        let to = parse_datetime("2026-05-20T12:00:00Z").expect("valid end");
        let windows = account_discovery_windows(from, to);

        assert_eq!(windows.len(), 3);
        assert!(windows[0].0 <= from);
        assert!(from - windows[0].0 < ChronoDuration::days(ACCOUNT_DISCOVERY_WINDOW_DAYS));
        assert_eq!(
            windows[0].0,
            account_discovery_windows(from + ChronoDuration::hours(1), to)[0].0
        );
        assert_eq!(windows.last().map(|window| window.1), Some(to));
        for pair in windows.windows(2) {
            assert_eq!(pair[0].1, pair[1].0);
        }
        assert!(windows
            .iter()
            .all(|(window_from, window_to)| window_from < window_to));
    }

    #[test]
    fn account_discovery_windows_ignore_empty_ranges() {
        let instant = parse_datetime("2026-05-01T00:00:00Z").expect("valid instant");
        assert!(account_discovery_windows(instant, instant).is_empty());
    }

    #[test]
    fn cached_account_calls_cover_fresher_narrower_lookbacks() {
        let cached_from = parse_datetime("2026-05-01T00:00:00Z").expect("valid start");
        let entry = CachedAccountCalls {
            fetched_at: Instant::now(),
            from: cached_from,
            calls: Vec::new(),
        };

        assert!(entry.covers(cached_from));
        assert!(entry.covers(cached_from + ChronoDuration::days(30)));
        assert!(!entry.covers(cached_from - ChronoDuration::seconds(1)));
    }

    #[test]
    fn expired_account_call_cache_is_not_reused() {
        let cached_from = parse_datetime("2026-05-01T00:00:00Z").expect("valid start");
        let entry = CachedAccountCalls {
            fetched_at: Instant::now()
                - Duration::from_secs(ACCOUNT_DISCOVERY_CACHE_TTL_SECONDS + 1),
            from: cached_from,
            calls: Vec::new(),
        };

        assert!(!entry.covers(cached_from));
    }

    #[test]
    fn discovery_results_respect_exact_dates_even_with_wider_cached_history() {
        let from = parse_datetime("2026-07-23T12:00:00Z").unwrap();
        let to = from + ChronoDuration::hours(1);
        let party = GongParty {
            email_address: Some("buyer@customer.com".into()),
            name: None,
            title: None,
            speaker_id: None,
            affiliation: None,
        };
        let calls: Vec<_> = [-1, 0, 3599, 3600]
            .into_iter()
            .map(|offset| {
                let mut call = test_call("event", vec![party.clone()]);
                call.metadata.id = offset.to_string();
                call.metadata.started = format_datetime(from + ChronoDuration::seconds(offset));
                call
            })
            .collect();
        let result =
            account_discovery_result(&calls, &parse_account_domains("customer.com"), from, to);
        assert_eq!(
            result
                .matching_calls
                .iter()
                .map(|c| c.metadata.id.as_str())
                .collect::<Vec<_>>(),
            vec!["0", "3599"]
        );
    }

    #[test]
    fn persistent_discovery_rechecks_recent_calls_and_incomplete_history() {
        let now = parse_datetime("2026-07-23T12:00:00Z").unwrap();
        let old_end = now - ChronoDuration::days(7);
        let mut entry = StoredDiscoveryWindow {
            window_from: (old_end - ChronoDuration::days(7)).timestamp(),
            window_to: old_end.timestamp(),
            fetched_at: (now - ChronoDuration::hours(1)).timestamp(),
            calls_json: "[]".into(),
        };
        assert!(entry.is_fresh(old_end, now));
        entry.window_to -= 1;
        assert!(!entry.is_fresh(old_end, now));
        entry.window_to = now.timestamp();
        assert!(!entry.is_fresh(now, now));
        entry.fetched_at = now.timestamp() - 60;
        assert!(entry.is_fresh(now, now));
        entry.window_to = now.timestamp() - 601;
        assert!(!entry.is_fresh(now, now));
        entry.window_to = old_end.timestamp();
        entry.fetched_at = now.timestamp() - ACCOUNT_DISCOVERY_HISTORY_TTL_SECONDS;
        assert!(!entry.is_fresh(old_end, now));
    }

    #[test]
    fn discovery_scope_isolates_connections_but_survives_token_rotation() {
        let config =
            GongConfig::oauth("first-token".into(), "https://api.gong.io".into(), None).unwrap();
        let mut client = GongClient::new(config).unwrap();
        let key = client.discovery_cache_key("vault-a");
        assert_ne!(key, client.discovery_cache_key("vault-b"));
        client.config.auth = GongAuth::Bearer {
            access_token: "rotated-token".into(),
        };
        assert_eq!(key, client.discovery_cache_key("vault-a"));
        client.config.workspace_id = Some("other-workspace".into());
        assert_ne!(key, client.discovery_cache_key("vault-a"));
        client.config.workspace_id = None;
        client.config.discovery_generation = "new-connection".into();
        assert_ne!(key, client.discovery_cache_key("vault-a"));
    }

    #[tokio::test]
    #[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
    async fn persistent_discovery_reuses_history_after_restart_and_force_refresh_bypasses_it() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let url = std::env::var("IDA_TEST_DATABASE_URL").expect("disposable database required");
        let db = crate::db::CloudDB::new(&url).await.unwrap();
        let pool = db.get_pool();
        let vault = Uuid::new_v4().to_string();
        let actor = format!("{vault}@example.test");
        db.upsert_user_on_login(&actor, "Gong Test", None, "test")
            .await
            .unwrap();
        db.register_vault(
            &vault,
            "Gong Test",
            None,
            None,
            &actor,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        sqlx::query("INSERT INTO gong_integrations (vault_id, api_base_url, configured_by, created_at, updated_at) VALUES ($1, 'https://api.gong.io', $2, 0, 0)")
            .bind(&vault).bind(&actor).execute(pool).await.unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let observed = count.clone();
        let fail_last_page = Arc::new(AtomicBool::new(false));
        let fail = fail_last_page.clone();
        let to = Utc::now();
        let from = to - ChronoDuration::days(90);
        let last_window_from =
            format_datetime(account_discovery_windows(from, to).last().unwrap().0);
        let app = Router::new().route("/v2/calls/extensive", post(move |Json(body): Json<Value>| {
            let count = observed.clone();
            let fail = fail.clone();
            let last_window_from = last_window_from.clone();
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                assert_eq!(body["contentSelector"]["exposedFields"]["parties"], true);
                let second_page = body.get("cursor").is_some();
                if second_page && fail.load(Ordering::SeqCst)
                    && body["filter"]["fromDateTime"] == last_window_from {
                    return (StatusCode::BAD_REQUEST, Json(json!({"error": "test failure"}))).into_response();
                }
                let records = if second_page { json!({}) } else { json!({"cursor": "page-2"}) };
                Json(json!({"records": records, "calls": [{
                    "metaData": {"id": format!("{}-{second_page}", body["filter"]["fromDateTime"]), "started": body["filter"]["fromDateTime"]},
                    "parties": [{"emailAddress": "buyer@customer.com"}]
                }]})).into_response()
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut client = GongClient {
            config: GongConfig {
                auth: GongAuth::Bearer {
                    access_token: "test".into(),
                },
                api_base_url: format!("http://{addr}"),
                workspace_id: None,
                discovery_generation: "test-generation".into(),
            },
            http: reqwest::Client::new(),
        };
        let domains = parse_account_domains("customer.com");
        let cold = client
            .fetch_account_calls(pool, &vault, from, to, &domains, false)
            .await
            .unwrap();
        let cold_requests = count.load(Ordering::SeqCst);
        assert_eq!(cold_requests, account_discovery_windows(from, to).len() * 2);
        assert_eq!(cold.matching_calls.len(), cold_requests - 2);
        let key = client.discovery_cache_key(&vault);
        // Simulate a process restart: only the database cache remains.
        ACCOUNT_DISCOVERY_CACHE.lock().await.remove(&key);
        let warm = client
            .fetch_account_calls(pool, &vault, from, to, &domains, false)
            .await
            .unwrap();
        assert_eq!(warm.matching_calls.len(), cold.matching_calls.len());
        assert_eq!(count.load(Ordering::SeqCst), cold_requests);
        // After the short TTL, only recent buckets should need Gong requests.
        ACCOUNT_DISCOVERY_CACHE.lock().await.remove(&key);
        sqlx::query(
            "UPDATE gong_discovery_windows SET fetched_at = fetched_at - 601 WHERE vault_id = $1",
        )
        .bind(&vault)
        .execute(pool)
        .await
        .unwrap();
        client
            .fetch_account_calls(pool, &vault, from, to, &domains, false)
            .await
            .unwrap();
        let recent_requests = count.load(Ordering::SeqCst) - cold_requests;
        assert!([2, 4].contains(&recent_requests));
        let before_force = count.load(Ordering::SeqCst);
        client
            .fetch_account_calls(pool, &vault, from, to, &domains, true)
            .await
            .unwrap();
        assert_eq!(count.load(Ordering::SeqCst) - before_force, cold_requests);
        eprintln!("Gong discovery requests: cold={cold_requests}, restart=0, expired recent cache={recent_requests}");
        let other_account = client
            .fetch_account_calls(
                pool,
                &vault,
                from,
                to,
                &parse_account_domains("unrelated.test"),
                false,
            )
            .await
            .unwrap();
        assert!(other_account.matching_calls.is_empty());
        assert_eq!(count.load(Ordering::SeqCst), before_force + cold_requests);
        // A reconnect cannot read the old connection's cache. A failed second
        // page must not publish a partial bucket, but other finished buckets
        // survive and are reused by the retry.
        client.config.discovery_generation = "replacement-connection".into();
        fail_last_page.store(true, Ordering::SeqCst);
        assert!(client
            .fetch_account_calls(pool, &vault, from, to, &domains, false)
            .await
            .is_err());
        let new_key = client.discovery_cache_key(&vault);
        let saved: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM gong_discovery_windows WHERE vault_id = $1 AND scope_key = $2",
        )
        .bind(&vault)
        .bind(&new_key)
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(saved > 0);
        assert!(saved < (cold_requests / 2) as i64);
        let before_retry = count.load(Ordering::SeqCst);
        fail_last_page.store(false, Ordering::SeqCst);
        let recovered = client
            .fetch_account_calls(pool, &vault, from, to, &domains, false)
            .await
            .unwrap();
        assert_eq!(recovered.matching_calls.len(), cold.matching_calls.len());
        assert_eq!(
            count.load(Ordering::SeqCst) - before_retry,
            cold_requests - saved as usize * 2
        );
        // Disconnect cascades through persisted metadata.
        sqlx::query("DELETE FROM gong_integrations WHERE vault_id = $1")
            .bind(&vault)
            .execute(pool)
            .await
            .unwrap();
        let remaining: i64 =
            sqlx::query_scalar("SELECT count(*) FROM gong_discovery_windows WHERE vault_id = $1")
                .bind(&vault)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(remaining, 0);
        server.abort();
    }

    #[test]
    fn normalizes_account_domains_conservatively() {
        assert_eq!(
            normalize_domain("https://www.Example.com/path"),
            Some("example.com".to_string())
        );
        assert_eq!(normalize_domain("localhost"), None);
        assert_eq!(normalize_domain("person@example.com"), None);
    }

    #[test]
    fn only_external_participant_domains_are_candidates() {
        let call = test_call(
            "event",
            vec![
                GongParty {
                    email_address: Some("rep@ida.example".to_string()),
                    name: Some("Rep".to_string()),
                    title: Some("Account Executive".to_string()),
                    speaker_id: Some("1".to_string()),
                    affiliation: Some("Internal".to_string()),
                },
                GongParty {
                    email_address: Some("buyer@Customer.com".to_string()),
                    name: Some("Buyer".to_string()),
                    title: Some("VP Engineering".to_string()),
                    speaker_id: Some("2".to_string()),
                    affiliation: Some("External".to_string()),
                },
            ],
        );
        assert_eq!(
            external_party_domains(&call),
            HashSet::from(["customer.com".to_string()])
        );
    }

    #[test]
    fn account_import_matches_any_participant_on_any_configured_domain() {
        let call = test_call(
            "event",
            vec![GongParty {
                email_address: Some("buyer@division.customer.com".to_string()),
                name: Some("Buyer".to_string()),
                title: None,
                speaker_id: Some("2".to_string()),
                affiliation: None,
            }],
        );
        let domains = parse_account_domains(
            "https://customer.com, https://division.customer.com/path; other.example",
        );
        assert!(domains.contains("customer.com"));
        assert!(domains.contains("division.customer.com"));
        assert!(call_matches_account_domains(&call, &domains));
        assert!(!call_matches_account_domains(
            &call,
            &HashSet::from(["unrelated.example".to_string()]),
        ));
    }

    #[test]
    fn deterministic_transcript_ids_are_stable() {
        let first = deterministic_transcript_id("123", 0);
        assert_eq!(first, deterministic_transcript_id("123", 0));
        assert_ne!(first, deterministic_transcript_id("123", 1));
        assert!(Uuid::parse_str(&first).is_ok());
    }

    #[test]
    fn deterministic_account_import_session_ids_are_stable_and_vault_scoped() {
        let first = deterministic_gong_session_id("vault-a", "call-123", None);
        assert_eq!(
            first,
            deterministic_gong_session_id("vault-a", "call-123", None)
        );
        assert_ne!(
            first,
            deterministic_gong_session_id("vault-b", "call-123", None)
        );
        assert!(Uuid::parse_str(&first).is_ok());
    }

    #[test]
    fn split_gong_calls_share_one_google_calendar_session_identity() {
        let first = deterministic_gong_session_id(
            "vault-a",
            "call-part-1",
            Some("calendar-event@google.com"),
        );
        let second =
            deterministic_gong_session_id("vault-a", "call-part-2", Some("calendar-event"));
        assert_eq!(first, second);
        assert_ne!(
            first,
            deterministic_gong_session_id(
                "vault-a",
                "call-part-2",
                Some("different-event@google.com"),
            )
        );
    }

    #[test]
    fn infers_email_placeholder_names_like_account_overview() {
        assert_eq!(
            infer_display_name_from_email("jane.smith@example.com").as_deref(),
            Some("Jane Smith")
        );
        assert_eq!(
            infer_display_name_from_email("alex-j_lee@example.com").as_deref(),
            Some("Alex J Lee")
        );
        assert_eq!(infer_display_name_from_email("@example.com"), None);
    }

    #[test]
    fn workspace_credentials_are_encrypted_with_workspace_bound_aad() {
        let cipher = CredentialCipher::from_key(&[7u8; 32]).expect("cipher");
        let sealed = cipher
            .encrypt("vault-a", "access_key", "gong-secret")
            .expect("encrypt");
        assert!(!sealed
            .windows("gong-secret".len())
            .any(|window| window == b"gong-secret"));
        assert_eq!(
            cipher
                .decrypt("vault-a", "access_key", &sealed)
                .expect("decrypt"),
            "gong-secret"
        );
        assert!(cipher.decrypt("vault-b", "access_key", &sealed).is_err());
        assert!(cipher
            .decrypt("vault-a", "access_key_secret", &sealed)
            .is_err());
    }

    #[test]
    fn oauth_state_digests_are_stable_and_do_not_expose_state() {
        let raw = "private-one-time-oauth-state";
        let digest = oauth_state_hash(raw);
        assert_eq!(digest, oauth_state_hash(raw));
        assert_ne!(digest, oauth_state_hash("different-state"));
        assert!(!digest.contains(raw));
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn oauth_token_response_accepts_customer_api_context() {
        let response: GongOAuthTokenResponse = serde_json::from_value(json!({
            "access_token": "access",
            "refresh_token": "refresh",
            "expires_in": 86400,
            "token_type": "Bearer",
            "scope": GONG_OAUTH_SCOPES,
            "api_base_url_for_customer": "https://company-17.api.gong.io"
        }))
        .expect("token response");
        assert_eq!(response.expires_in, 86400);
        assert_eq!(
            normalize_api_base_url(&response.api_base_url_for_customer).expect("valid URL"),
            "https://company-17.api.gong.io"
        );
    }

    #[test]
    fn api_base_url_is_restricted_to_gong_https_hosts() {
        assert_eq!(
            normalize_api_base_url("https://company-17.api.gong.io/").expect("valid"),
            "https://company-17.api.gong.io"
        );
        assert!(normalize_api_base_url("http://api.gong.io").is_err());
        assert!(normalize_api_base_url("https://api.gong.io.evil.example").is_err());
        assert!(normalize_api_base_url("https://api.gong.io:8443").is_err());
    }

    #[test]
    fn exact_calendar_event_match_is_required() {
        let expected = "abcde@google.com";
        assert!(calendar_event_ids_match("abcde", expected));
        assert!(calendar_event_ids_match(expected, "abcde"));
        assert!(calendar_event_ids_match(expected, expected));
        assert!(!calendar_event_ids_match(expected, "other@google.com"));
        assert!(!calendar_event_ids_match("abcde", "abcde@outlook.com"));
    }

    #[test]
    fn google_suffix_normalization_does_not_collapse_recurring_instances() {
        assert!(!calendar_event_ids_match(
            "series",
            "series_R20260723T200000@google.com_2026-07-23T20:00:00Z"
        ));
        assert_eq!(canonical_calendar_event_id(" series@google.com "), "series");
    }

    #[test]
    fn extensive_call_parties_deserialize_titles() {
        let response: ExtensiveCallsResponse = serde_json::from_value(json!({
            "records": {},
            "calls": [{
                "metaData": {
                    "id": "123",
                    "title": "Demo",
                    "started": "2026-07-23T12:00:00Z",
                    "duration": 60,
                    "calendarEventId": "event"
                },
                "parties": [{
                    "emailAddress": "buyer@example.com",
                    "name": "Buyer",
                    "title": "VP Engineering",
                    "speakerId": "2",
                    "affiliation": "External"
                }]
            }]
        }))
        .expect("response should deserialize");

        assert_eq!(
            response.calls[0].parties[0].title.as_deref(),
            Some("VP Engineering")
        );
    }

    #[test]
    fn gong_payloads_ignore_forward_compatible_fields() {
        let response: TranscriptsResponse = serde_json::from_value(json!({
            "requestId": "request",
            "records": { "currentPageSize": 1 },
            "futureField": true,
            "callTranscripts": [{
                "callId": "123",
                "transcript": [{
                    "speakerId": "speaker",
                    "topic": "Introductions",
                    "sentences": [{
                        "start": 0,
                        "end": 1000,
                        "text": "Hello",
                        "confidence": 0.99
                    }]
                }]
            }]
        }))
        .expect("response should deserialize");
        assert_eq!(response.call_transcripts[0].call_id, "123");
        assert_eq!(
            response.call_transcripts[0].transcript[0].sentences[0].text,
            "Hello"
        );
    }
}
