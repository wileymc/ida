//! Proxy client module for routing API calls through the server
//!
//! This module handles all outgoing API requests by routing them through
//! the deployed proxy server, keeping API keys secure on the server side.

#![allow(dead_code)]

use anyhow::{Context, Result};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde::Serialize;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{OnceLock, RwLock};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{debug, warn};

/// Frontend event name emitted when a proxy call returns 402 free_tier_required.
/// The React app listens for this to surface the upgrade modal.
pub const EVENT_FREE_TIER_REQUIRED: &str = "subscription:free-tier-required";

/// Global AppHandle for emitting Tauri events from non-command code paths
/// (e.g. when a proxy HTTP response indicates free-tier status).
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// Suppression window so we don't fire the upgrade event on every AI call when the
/// user is sitting on the free tier. Once the modal pops open, give them 10s to
/// react before re-emitting.
static LAST_EMIT_MS: AtomicI64 = AtomicI64::new(0);
const FREE_TIER_EMIT_THROTTLE_MS: i64 = 10_000;

/// Stash the AppHandle during Tauri setup so proxy-layer code can emit events.
pub fn set_app_handle(handle: AppHandle) {
    let _ = APP_HANDLE.set(handle);
}

/// If a proxy response is 402, fire the free-tier-required event (throttled) and
/// return the response unchanged so callers can surface the body via .text() etc.
///
/// The 402 status code is reserved exclusively for the free-tier denial path on the
/// `/api/proxy/*` routes — any 402 here means "user is on the free tier."
fn detect_free_tier(response: reqwest::Response) -> reqwest::Response {
    if response.status() != reqwest::StatusCode::PAYMENT_REQUIRED {
        return response;
    }
    emit_free_tier_event();
    response
}

fn emit_free_tier_event() {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let last = LAST_EMIT_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(last) <= FREE_TIER_EMIT_THROTTLE_MS {
        return;
    }
    LAST_EMIT_MS.store(now_ms, Ordering::Relaxed);

    let Some(handle) = APP_HANDLE.get() else {
        return;
    };
    match Emitter::emit(handle, EVENT_FREE_TIER_REQUIRED, ()) {
        Ok(()) => debug!("Emitted free-tier-required event"),
        Err(e) => warn!(error = %e, "Failed to emit free-tier event"),
    }
}

/// Get the proxy base URL (embedded at build time)
pub fn get_proxy_url() -> Option<&'static str> {
    let url = option_env!("IDA_SERVER_URL").unwrap_or("");
    if !url.is_empty() {
        return Some(url);
    }

    let legacy_url = option_env!("PROXY_URL").unwrap_or("");
    if legacy_url.is_empty() {
        None
    } else {
        Some(legacy_url)
    }
}

/// Check if proxy is configured
pub fn is_proxy_enabled() -> bool {
    get_proxy_url().is_some()
}

lazy_static::lazy_static! {
    static ref PROXY_CLIENT: reqwest::Client = reqwest::Client::builder()
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .expect("Failed to create proxy HTTP client");

    /// Global auth token storage - set when user logs in, cleared on logout
    static ref AUTH_TOKEN: RwLock<Option<String>> = RwLock::new(None);
}

/// Set the global auth token (called after successful login)
pub fn set_auth_token(token: Option<String>) {
    if let Ok(mut guard) = AUTH_TOKEN.write() {
        *guard = token;
    }
}

/// Get the current auth token
pub fn get_auth_token() -> Option<String> {
    AUTH_TOKEN.read().ok().and_then(|guard| guard.clone())
}

fn workspace_headers() -> HeaderMap {
    let workspace = APP_HANDLE
        .get()
        .and_then(|app| app.try_state::<crate::AppState>())
        .and_then(|state| crate::get_primary_active_workspace_vault_id(&state));
    crate::subscription::workspace_headers(workspace.as_deref())
}

/// Make a JSON POST request through the proxy
pub async fn proxy_post_json<T: Serialize>(
    endpoint: &str,
    body: &T,
    auth_token: Option<&str>,
) -> Result<reqwest::Response> {
    let proxy_url =
        get_proxy_url().context("IDA_SERVER_URL not configured - cannot make API calls")?;

    let url = format!("{}/api/proxy{}", proxy_url, endpoint);
    eprintln!("[PROXY] POST {}", url);

    let mut headers = workspace_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    // Use provided token, or fall back to global auth token
    let token_to_use = auth_token.map(|s| s.to_string()).or_else(get_auth_token);

    if let Some(token) = token_to_use {
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", token)).context("Invalid auth token")?,
        );
    }

    let response = PROXY_CLIENT
        .post(&url)
        .headers(headers)
        .json(body)
        .send()
        .await
        .map_err(|e| {
            eprintln!("[PROXY ERROR] Request failed: {:?}", e);
            eprintln!("[PROXY ERROR] URL was: {}", url);
            anyhow::anyhow!("Failed to send request to proxy: {}", e)
        })?;

    Ok(detect_free_tier(response))
}

/// Make a multipart POST request through the proxy (for audio uploads)
pub async fn proxy_post_multipart(
    endpoint: &str,
    form: reqwest::multipart::Form,
    auth_token: Option<&str>,
) -> Result<reqwest::Response> {
    let proxy_url =
        get_proxy_url().context("IDA_SERVER_URL not configured - cannot make API calls")?;

    let url = format!("{}/api/proxy{}", proxy_url, endpoint);
    eprintln!("[PROXY] POST multipart {}", url);

    let mut request = PROXY_CLIENT
        .post(&url)
        .headers(workspace_headers())
        .multipart(form);

    // Use provided token, or fall back to global auth token
    let token_to_use = auth_token.map(|s| s.to_string()).or_else(get_auth_token);

    if let Some(token) = token_to_use {
        request = request.header(AUTHORIZATION, format!("Bearer {}", token));
    }

    let response = request
        .send()
        .await
        .context("Failed to send multipart request to proxy")?;

    Ok(detect_free_tier(response))
}

/// Fetch AssemblyAI real-time token from the proxy server
/// Returns a temporary token that can be used for WebSocket authentication
pub async fn fetch_assemblyai_token(auth_token: Option<&str>) -> Result<String> {
    let proxy_url =
        get_proxy_url().context("PROXY_URL not configured - cannot fetch AssemblyAI token")?;

    let url = format!(
        "{}/api/proxy{}",
        proxy_url,
        endpoints::ASSEMBLYAI_REALTIME_TOKEN
    );
    eprintln!("[PROXY] POST {}", url);

    let mut request = PROXY_CLIENT.post(&url).headers(workspace_headers());

    // Use provided token, or fall back to global auth token
    let token_to_use = auth_token.map(|s| s.to_string()).or_else(get_auth_token);

    if let Some(token) = token_to_use {
        request = request.header(AUTHORIZATION, format!("Bearer {}", token));
    }

    let response = request
        .send()
        .await
        .context("Failed to fetch AssemblyAI token from proxy")?;
    let response = detect_free_tier(response);

    if !response.status().is_success() {
        let status = response.status();
        let error_text = response.text().await.unwrap_or_default();
        anyhow::bail!(
            "Failed to get AssemblyAI token: {} - {}",
            status,
            error_text
        );
    }

    #[derive(serde::Deserialize)]
    struct TokenResponse {
        token: String,
    }

    let token_response: TokenResponse = response
        .json()
        .await
        .context("Failed to parse AssemblyAI token response")?;

    Ok(token_response.token)
}

/// Proxy endpoints
pub mod endpoints {
    // OpenAI
    pub const OPENAI_CHAT: &str = "/openai/chat";
    pub const OPENAI_RESPONSES: &str = "/openai/responses";
    pub const OPENAI_EMBEDDINGS: &str = "/openai/embeddings";
    pub const OPENAI_IMAGES: &str = "/openai/images";

    // Groq
    pub const GROQ_CHAT: &str = "/groq/chat";

    // AssemblyAI
    pub const ASSEMBLYAI_REALTIME_TOKEN: &str = "/assemblyai/realtime/token";
    pub const ASSEMBLYAI_UPLOAD: &str = "/assemblyai/upload";
    pub const ASSEMBLYAI_TRANSCRIPT: &str = "/assemblyai/transcript";

    // Hunter
    pub const HUNTER_DOMAIN_SEARCH: &str = "/hunter/domain-search";
}
