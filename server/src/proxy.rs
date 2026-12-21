mod agent_tools;

use axum::{
    body::Body,
    extract::{Json, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use futures_util::StreamExt;
use lru::LruCache;
use once_cell::sync::Lazy;
use reqwest::Client;
use serde_json::json;
use serde_json::Value;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::{debug, error, info, instrument, warn};
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::auth::{AuthState, AuthenticatedUser};

/// Cache entry for user access checks
/// Caches the result of access checks to avoid repeated DB/Stripe calls
struct AccessCacheEntry {
    has_access: bool,
    cached_at: Instant,
}

/// User access cache - stores access check results for 5 minutes
/// This dramatically reduces latency for repeated requests
static ACCESS_CACHE: Lazy<Mutex<LruCache<String, AccessCacheEntry>>> =
    Lazy::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(1000).unwrap())));

/// How long to cache access check results (5 minutes)
const ACCESS_CACHE_TTL: Duration = Duration::from_secs(300);

#[derive(Clone)]
struct FaviconCacheEntry {
    status: StatusCode,
    content_type: String,
    body: Vec<u8>,
    cached_at: Instant,
}

const FAVICON_CACHE_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const FAVICON_ERROR_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

static FAVICON_CACHE: Lazy<Mutex<LruCache<String, FaviconCacheEntry>>> =
    Lazy::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(2048).unwrap())));

// Browser caching can be disabled during development and several mounted logo
// instances can request the same domain simultaneously. A per-key async lock
// collapses those misses to one Google request without serializing other domains.
static FAVICON_REQUEST_LOCKS: Lazy<Mutex<LruCache<String, Arc<tokio::sync::Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(2048).unwrap())));

fn cached_favicon(key: &str) -> Option<FaviconCacheEntry> {
    let mut cache = FAVICON_CACHE.lock().ok()?;
    let entry = cache.get(key)?.clone();
    let ttl = if entry.status.is_success() {
        FAVICON_CACHE_TTL
    } else {
        FAVICON_ERROR_CACHE_TTL
    };
    if entry.cached_at.elapsed() < ttl {
        return Some(entry);
    }
    cache.pop(key);
    None
}

fn cache_favicon(
    key: String,
    status: StatusCode,
    content_type: impl Into<String>,
    body: Vec<u8>,
) -> FaviconCacheEntry {
    let entry = FaviconCacheEntry {
        status,
        content_type: content_type.into(),
        body,
        cached_at: Instant::now(),
    };
    if let Ok(mut cache) = FAVICON_CACHE.lock() {
        cache.put(key, entry.clone());
    }
    entry
}

fn favicon_request_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let Ok(mut locks) = FAVICON_REQUEST_LOCKS.lock() else {
        return Arc::new(tokio::sync::Mutex::new(()));
    };
    if let Some(lock) = locks.get(key) {
        return Arc::clone(lock);
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.put(key.to_string(), Arc::clone(&lock));
    lock
}

fn favicon_response(entry: FaviconCacheEntry) -> Response {
    let cache_control = if entry.status.is_success() {
        "public, max-age=2592000, stale-while-revalidate=604800"
    } else {
        "public, max-age=300"
    };
    Response::builder()
        .status(entry.status)
        .header(header::CONTENT_TYPE, entry.content_type)
        .header(header::CACHE_CONTROL, cache_control)
        .body(Body::from(entry.body))
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to build favicon response",
            )
                .into_response()
        })
}

/// Structured 402 body for clients that want to branch on free-tier vs other denial reasons.
/// `error: "free_tier_required"` is the contract — the frontend opens the upgrade modal
/// instead of surfacing a generic error.
fn free_tier_denial() -> Response {
    let body = json!({
        "error": "free_tier_required",
        "message": "Upgrade to Pro to use AI features. Your app data is unaffected.",
    });
    (StatusCode::PAYMENT_REQUIRED, Json(body)).into_response()
}

fn request_workspace(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-ida-workspace-id")?.to_str().ok()
}

/// Check if user has valid access to use the proxy endpoints
/// Returns Ok(()) if access is granted, Err(Response) if denied
///
/// This function caches access results for 5 minutes to avoid repeated
/// database and Stripe API calls on every request.
async fn check_user_access(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    workspace: Option<&str>,
) -> Result<(), Response> {
    let email_lower = user.email.to_lowercase();

    // Older clients send account-level requests. Default these to the member's
    // sponsored workspace. Record tools supply the target vault explicitly.
    if let Some(sponsor) = crate::subscription::sponsored_workspace_id() {
        if workspace.is_none_or(|workspace| workspace == sponsor)
            && crate::subscription::is_sponsored_member(&state.db, &user.email)
                .await
                .map_err(|e| crate::subscription::sponsorship_lookup_error(e).into_response())?
        {
            let row =
                state.db.get_user_by_email(&user.email).await.map_err(|e| {
                    crate::subscription::sponsorship_lookup_error(e).into_response()
                })?;
            if row.is_some_and(|u| !u.blocked) {
                return Ok(());
            }
            return Err((StatusCode::FORBIDDEN, "Account unavailable").into_response());
        }
    }

    // 0. Check cache first - this is the fast path.
    // Read the cached entry into a local copy so we drop the std::sync MutexGuard before
    // any subsequent .await; holding it across .await makes the future !Send and breaks
    // the axum Handler trait bound on every handler that calls this function.
    let cached_decision: Option<bool> = {
        let mut cache = ACCESS_CACHE
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned").into_response())?;
        cache.get(&email_lower).and_then(|entry| {
            if entry.cached_at.elapsed() < ACCESS_CACHE_TTL {
                Some(entry.has_access)
            } else {
                None
            }
        })
    };
    match cached_decision {
        Some(true) => {
            debug!(email = %user.email, "Access granted (cached)");
            return Ok(());
        }
        Some(false) => {
            debug!(email = %user.email, "Access denied (cached)");
            return Err(free_tier_denial());
        }
        None => {}
    }

    // 1. Allowlist (free access)
    if crate::subscription::is_allowlisted_email(&user.email) {
        debug!(email = %user.email, "User is allowlisted, granting access");
        cache_access_result(&email_lower, true);
        return Ok(());
    }

    // 2. Read the user's row once — covers super admin, blocked, and entitlement state.
    let user_row = match state.db.get_user_by_email(&email_lower).await {
        Ok(Some(u)) => Some(u),
        Ok(None) => None,
        Err(e) => {
            warn!(error = %e, email = %user.email, "Failed to load user row for access check");
            None
        }
    };

    if let Some(ref row) = user_row {
        if row.is_super_admin {
            debug!(email = %user.email, "User is super admin, granting access");
            cache_access_result(&email_lower, true);
            return Ok(());
        }
        if row.blocked {
            warn!(email = %user.email, "User is blocked");
            cache_access_result(&email_lower, false);
            return Err((StatusCode::FORBIDDEN, "Your account has been blocked.").into_response());
        }

        let now = chrono::Utc::now().timestamp();
        if row.has_access_at(now) {
            debug!(
                email = %user.email,
                source = %row.access_source,
                status = %row.access_status,
                "User has valid entitlement, granting access",
            );
            cache_access_result(&email_lower, true);
            return Ok(());
        }
    }

    // 3. Stripe live check. Stripe remains the source of truth for paid subscriptions
    // if a webhook was delayed. The initial 14-day trial is handled above by Ida.
    match state.db.get_customer_id(&user.email).await {
        Ok(Some(customer_id)) => {
            match crate::subscription::fetch_stripe_subscription(&customer_id).await {
                Ok(status) if status.is_active => {
                    debug!(email = %user.email, "User has active Stripe subscription, granting access");
                    cache_access_result(&email_lower, true);
                    return Ok(());
                }
                Ok(_) => {}
                Err(e) => {
                    warn!(error = %e, email = %user.email, "Failed to check Stripe subscription");
                }
            }
        }
        Ok(None) => {}
        Err(e) => {
            warn!(error = %e, email = %user.email, "Failed to get customer ID");
        }
    }

    // No active entitlement → free tier. The app itself still works (these gates only
    // run in front of the AI proxy endpoints); the user just can't make AI calls until
    // they start a trial or resubscribe via Stripe Checkout.
    info!(email = %user.email, "User on free tier; denying AI proxy access");
    cache_access_result(&email_lower, false);
    Err(free_tier_denial())
}

/// Cache an access check result
fn cache_access_result(email: &str, has_access: bool) {
    if let Ok(mut cache) = ACCESS_CACHE.lock() {
        cache.put(
            email.to_string(),
            AccessCacheEntry {
                has_access,
                cached_at: Instant::now(),
            },
        );
    }
}

/// Invalidate cached access for a user. Called when a Stripe webhook informs us
/// that a subscription state changed, so the user doesn't have to wait up to 5
/// minutes for the cache TTL to expire.
pub fn invalidate_access_cache(email: &str) {
    if let Ok(mut cache) = ACCESS_CACHE.lock() {
        cache.pop(&email.to_lowercase());
    }
}

// Cached API keys - loaded once at startup
static OPENAI_API_KEY: Lazy<Option<String>> = Lazy::new(|| std::env::var("OPENAI_API_KEY").ok());
static GROQ_API_KEY: Lazy<Option<String>> = Lazy::new(|| std::env::var("GROQ_API_KEY").ok());
static ASSEMBLYAI_API_KEY: Lazy<Option<String>> =
    Lazy::new(|| std::env::var("ASSEMBLYAI_API_KEY").ok());
static HUNTER_API_KEY: Lazy<Option<String>> = Lazy::new(|| std::env::var("HUNTER_API_KEY").ok());

// Shared HTTP client with connection pooling and keep-alive
// This significantly reduces latency by reusing connections
static HTTP_CLIENT: Lazy<Client> = Lazy::new(|| {
    Client::builder()
        // Keep connections alive for reuse
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(Duration::from_secs(90))
        // Connection timeout
        .connect_timeout(Duration::from_secs(10))
        // Enable TCP keepalive
        .tcp_keepalive(Duration::from_secs(60))
        // Enable TCP nodelay for lower latency
        .tcp_nodelay(true)
        // Compress requests if supported
        .gzip(true)
        .build()
        .expect("Failed to create HTTP client")
});

fn is_allowed_external_image_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "lh3.googleusercontent.com"
        || host == "lh4.googleusercontent.com"
        || host == "lh5.googleusercontent.com"
        || host == "lh6.googleusercontent.com"
        || host.ends_with(".googleusercontent.com")
}

#[derive(serde::Deserialize)]
struct ExternalImageQuery {
    url: String,
}

#[derive(serde::Deserialize)]
struct FaviconQuery {
    domain: String,
    sz: Option<u32>,
}

/// Proxy external profile images through same-origin so COEP pages can render
/// them without requiring third-party CORP/CORS headers.
///
/// No auth required — only allowlisted image hosts are proxied, and `<img>` tags
/// (used in Tauri) cannot send Bearer tokens.
#[instrument(skip_all)]
async fn proxy_external_image(Query(query): Query<ExternalImageQuery>) -> Response {
    let parsed = match reqwest::Url::parse(&query.url) {
        Ok(url) => url,
        Err(_) => {
            return (StatusCode::BAD_REQUEST, "Invalid image URL").into_response();
        }
    };

    if parsed.scheme() != "https" {
        return (StatusCode::BAD_REQUEST, "Only https image URLs are allowed").into_response();
    }

    let Some(host) = parsed.host_str() else {
        return (StatusCode::BAD_REQUEST, "Image URL host is required").into_response();
    };

    if !is_allowed_external_image_host(host) {
        return (StatusCode::BAD_REQUEST, "Image host is not allowlisted").into_response();
    }

    let upstream = match HTTP_CLIENT.get(parsed).send().await {
        Ok(resp) => resp,
        Err(e) => {
            warn!(error = %e, "Failed to fetch upstream external image");
            return (StatusCode::BAD_GATEWAY, "Failed to fetch external image").into_response();
        }
    };

    if !upstream.status().is_success() {
        return (
            StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            "Upstream image request failed",
        )
            .into_response();
    }

    let content_type = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();

    if !content_type.starts_with("image/") {
        return (StatusCode::BAD_GATEWAY, "Upstream did not return an image").into_response();
    }

    let bytes = match upstream.bytes().await {
        Ok(b) => b,
        Err(e) => {
            warn!(error = %e, "Failed reading upstream image response");
            return (StatusCode::BAD_GATEWAY, "Failed to read external image").into_response();
        }
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "private, no-cache")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to build image response",
            )
                .into_response()
        })
}

/// Proxy Google S2 favicons through same-origin so they work under COEP.
///
/// No auth required — only fetches from Google's public S2 service, and `<img>`
/// tags (used in Tauri) cannot send Bearer tokens.
#[instrument(skip_all, level = "debug")]
async fn proxy_favicon(Query(query): Query<FaviconQuery>) -> Response {
    if std::env::var("ENABLE_FAVICON_PROXY").as_deref() != Ok("true")
        && std::env::var("ENABLE_REMOTE_FAVICONS").as_deref() != Ok("true")
    {
        return StatusCode::NO_CONTENT.into_response();
    }
    let domain = query.domain.trim().to_ascii_lowercase();
    if domain.is_empty() {
        return (StatusCode::BAD_REQUEST, "domain is required").into_response();
    }

    if domain
        .chars()
        .any(|ch| !(ch.is_ascii_alphanumeric() || ch == '.' || ch == '-'))
    {
        return (
            StatusCode::BAD_REQUEST,
            "domain contains invalid characters",
        )
            .into_response();
    }

    let size = query.sz.unwrap_or(128).clamp(16, 256);
    let cache_key = format!("{domain}:{size}");
    if let Some(entry) = cached_favicon(&cache_key) {
        return favicon_response(entry);
    }

    let request_lock = favicon_request_lock(&cache_key);
    let _request_guard = request_lock.lock().await;
    if let Some(entry) = cached_favicon(&cache_key) {
        return favicon_response(entry);
    }

    let upstream_url = format!(
        "https://www.google.com/s2/favicons?domain={}&sz={}",
        domain, size
    );

    let upstream = match HTTP_CLIENT.get(upstream_url).send().await {
        Ok(resp) => resp,
        Err(e) => {
            warn!(error = %e, "Failed to fetch upstream favicon");
            return favicon_response(cache_favicon(
                cache_key,
                StatusCode::BAD_GATEWAY,
                "text/plain; charset=utf-8",
                b"Failed to fetch favicon".to_vec(),
            ));
        }
    };

    if !upstream.status().is_success() {
        let status =
            StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        return favicon_response(cache_favicon(
            cache_key,
            status,
            "text/plain; charset=utf-8",
            b"Upstream favicon request failed".to_vec(),
        ));
    }

    let content_type = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .to_string();

    let bytes = match upstream.bytes().await {
        Ok(b) => b,
        Err(e) => {
            warn!(error = %e, "Failed reading upstream favicon response");
            return favicon_response(cache_favicon(
                cache_key,
                StatusCode::BAD_GATEWAY,
                "text/plain; charset=utf-8",
                b"Failed to read favicon".to_vec(),
            ));
        }
    };

    favicon_response(cache_favicon(
        cache_key,
        StatusCode::OK,
        content_type,
        bytes.to_vec(),
    ))
}

/// Get OpenAI API key or return error response
fn get_openai_key() -> Result<&'static str, Response> {
    OPENAI_API_KEY.as_deref().ok_or_else(|| {
        error!("OPENAI_API_KEY environment variable not set");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Server configuration error: OPENAI_API_KEY not set",
        )
            .into_response()
    })
}

/// Get Groq API key or return error response
fn get_groq_key() -> Result<&'static str, Response> {
    GROQ_API_KEY.as_deref().ok_or_else(|| {
        error!("GROQ_API_KEY environment variable not set");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Server configuration error: GROQ_API_KEY not set",
        )
            .into_response()
    })
}

/// Get AssemblyAI API key or return error response
fn get_assemblyai_key() -> Result<&'static str, Response> {
    ASSEMBLYAI_API_KEY.as_deref().ok_or_else(|| {
        error!("ASSEMBLYAI_API_KEY environment variable not set");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Server configuration error: ASSEMBLYAI_API_KEY not set",
        )
            .into_response()
    })
}

fn get_hunter_key() -> Result<&'static str, Response> {
    HUNTER_API_KEY.as_deref().ok_or_else(|| {
        error!("HUNTER_API_KEY environment variable not set");
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "Contact discovery is not configured on this server",
        )
            .into_response()
    })
}

fn normalize_hunter_domain(value: &str) -> Option<String> {
    let mut domain = value.trim().to_ascii_lowercase();
    if let Some(stripped) = domain.strip_prefix("https://") {
        domain = stripped.to_string();
    } else if let Some(stripped) = domain.strip_prefix("http://") {
        domain = stripped.to_string();
    }
    domain = domain
        .trim_start_matches("www.")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_string();
    if domain.len() > 253
        || !domain.contains('.')
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain
            .chars()
            .any(|ch| !(ch.is_ascii_alphanumeric() || ch == '.' || ch == '-'))
    {
        return None;
    }
    Some(domain)
}

#[derive(serde::Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct HunterDomainSearchRequest {
    domain: String,
    limit: Option<u8>,
    department: Option<String>,
    seniority: Option<String>,
    decision_maker: Option<bool>,
}

#[instrument(skip_all, fields(domain))]
#[utoipa::path(
    post,
    path = "/hunter/domain-search",
    operation_id = "product_post_enrichment_hunter_domain_search",
    summary = "Proxy hunter domain search",
    request_body = HunterDomainSearchRequest,
    responses((status = 200, description = "Success", body = serde_json::Value))
)]
async fn proxy_hunter_domain_search(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<HunterDomainSearchRequest>,
) -> Response {
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }
    let api_key = match get_hunter_key() {
        Ok(key) => key,
        Err(response) => return response,
    };
    let Some(domain) = normalize_hunter_domain(&body.domain) else {
        return (
            StatusCode::BAD_REQUEST,
            "A valid company domain is required",
        )
            .into_response();
    };
    tracing::Span::current().record("domain", &domain);

    let mut query = vec![
        ("domain".to_string(), domain),
        (
            "limit".to_string(),
            body.limit.unwrap_or(10).clamp(1, 10).to_string(),
        ),
        ("api_key".to_string(), api_key.to_string()),
    ];
    if let Some(department) = body
        .department
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
    {
        query.push(("department".to_string(), department));
    }
    if let Some(seniority) = body
        .seniority
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
    {
        query.push(("seniority".to_string(), seniority));
    }
    if let Some(decision_maker) = body.decision_maker {
        query.push(("decision_maker".to_string(), decision_maker.to_string()));
    }

    let upstream = match HTTP_CLIENT
        .get("https://api.hunter.io/v2/domain-search")
        .query(&query)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            warn!(error = %error, "Hunter domain search failed");
            return (
                StatusCode::BAD_GATEWAY,
                "Contact search provider is unavailable",
            )
                .into_response();
        }
    };
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let payload = upstream.json::<Value>().await.unwrap_or_else(
        |_| json!({ "errors": [{ "details": "Hunter returned an unreadable response" }] }),
    );
    (status, Json(payload)).into_response()
}

// =============================================================================
// OpenAI Endpoints (Embeddings and Chat)
// =============================================================================

/// Proxy handler for OpenAI chat completions endpoint
#[instrument(skip_all, fields(streaming))]
async fn proxy_openai_chat(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_openai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    let is_streaming = body
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    tracing::Span::current().record("streaming", is_streaming);
    info!(
        streaming = is_streaming,
        "Received OpenAI chat completion request"
    );

    let response = match HTTP_CLIENT
        .post("https://api.openai.com/v1/chat/completions")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to send request to OpenAI");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from OpenAI");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "OpenAI API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    if is_streaming {
        let stream = response.bytes_stream();
        let body = Body::from_stream(stream);

        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(body)
            .unwrap()
    } else {
        let bytes = match response.bytes().await {
            Ok(b) => b,
            Err(e) => {
                error!(error = %e, "Failed to read response bytes from OpenAI");
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to read response: {}", e),
                )
                    .into_response();
            }
        };

        info!("OpenAI chat completion request completed successfully");
        (StatusCode::OK, bytes).into_response()
    }
}

/// Proxy handler for OpenAI Responses API requests. This is used by features
/// that need hosted tools such as web search rather than chat completions.
#[instrument(skip_all)]
async fn proxy_openai_responses(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_openai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    let is_streaming = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    info!(
        streaming = is_streaming,
        "Received OpenAI Responses API request"
    );
    let response = match HTTP_CLIENT
        .post("https://api.openai.com/v1/responses")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        // Compression can cause small SSE frames to sit in an intermediary's
        // buffer. Ask OpenAI for the byte stream as-is so tool lifecycle events
        // can be forwarded as soon as they are produced.
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            error!(error = %error, "Failed to send OpenAI Responses API request");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", error),
            )
                .into_response();
        }
    };

    let status = response.status();
    if is_streaming && status.is_success() {
        // Send a harmless SSE comment first. Besides confirming the connection
        // immediately, the padding gets the response past buffering thresholds
        // used by some reverse proxies before the first small OpenAI event.
        let stream_open = format!(": stream-open{}\n\n", " ".repeat(2_048));
        let stream = futures_util::stream::once(async move {
            Ok::<_, reqwest::Error>(axum::body::Bytes::from(stream_open))
        })
        .chain(response.bytes_stream());
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache, no-transform")
            .header("x-accel-buffering", "no")
            .body(Body::from_stream(stream))
            .unwrap_or_else(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to stream OpenAI Responses API response",
                )
                    .into_response()
            });
    }

    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            error!(error = %error, "Failed to read OpenAI Responses API response");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", error),
            )
                .into_response();
        }
    };

    if !status.is_success() {
        let error_text = String::from_utf8_lossy(&bytes);
        error!(status = %status, error = %error_text, "OpenAI Responses API returned error");
    } else {
        info!("OpenAI Responses API request completed successfully");
    }

    (
        StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        bytes,
    )
        .into_response()
}

/// Proxy handler for OpenAI embeddings endpoint
#[instrument(skip_all)]
async fn proxy_openai_embeddings(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_openai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    info!("Received OpenAI embeddings request");

    let response = match HTTP_CLIENT
        .post("https://api.openai.com/v1/embeddings")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to send embeddings request to OpenAI");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from OpenAI");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "OpenAI API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "Failed to read response bytes from OpenAI");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", e),
            )
                .into_response();
        }
    };

    info!("OpenAI embeddings request completed successfully");
    (StatusCode::OK, bytes).into_response()
}

// =============================================================================
// Groq Endpoints (Chat)
// =============================================================================

/// Proxy handler for Groq chat completions endpoint
#[instrument(skip_all, fields(streaming))]
async fn proxy_groq_chat(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_groq_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    let is_streaming = body
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    tracing::Span::current().record("streaming", is_streaming);
    info!(
        streaming = is_streaming,
        "Received Groq chat completion request"
    );

    let response = match HTTP_CLIENT
        .post("https://api.groq.com/openai/v1/chat/completions")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to send request to Groq");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from Groq");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "Groq API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    if is_streaming {
        let stream = response.bytes_stream();
        let body = Body::from_stream(stream);

        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(body)
            .unwrap()
    } else {
        let bytes = match response.bytes().await {
            Ok(b) => b,
            Err(e) => {
                error!(error = %e, "Failed to read response bytes from Groq");
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to read response: {}", e),
                )
                    .into_response();
            }
        };

        info!("Groq chat completion request completed successfully");
        (StatusCode::OK, bytes).into_response()
    }
}

// =============================================================================
// AssemblyAI Endpoints (Transcription)
// =============================================================================

/// Proxy handler for AssemblyAI real-time transcription token
/// Returns a temporary authentication token for WebSocket connections
#[instrument(skip_all)]
async fn proxy_assemblyai_realtime_token(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_assemblyai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    info!("Received AssemblyAI real-time token request");

    // AssemblyAI v3 streaming API uses GET with query parameters
    // Max expires_in_seconds is 600 (10 minutes)
    let response = match HTTP_CLIENT
        .get("https://streaming.assemblyai.com/v3/token")
        .header("Authorization", api_key)
        .query(&[("expires_in_seconds", "600")])
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to get AssemblyAI real-time token");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from AssemblyAI");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "AssemblyAI API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "Failed to read response bytes from AssemblyAI");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", e),
            )
                .into_response();
        }
    };

    info!("AssemblyAI real-time token request completed successfully");
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        bytes,
    )
        .into_response()
}

/// Proxy handler for AssemblyAI batch transcription (upload audio file)
#[instrument(skip_all, fields(content_type, body_size = body.len()))]
async fn proxy_assemblyai_upload(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_assemblyai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");

    info!(content_type, "Received AssemblyAI upload request");

    let response = match HTTP_CLIENT
        .post("https://api.assemblyai.com/v2/upload")
        .header("Authorization", api_key)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to upload to AssemblyAI");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from AssemblyAI");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "AssemblyAI API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "Failed to read response bytes from AssemblyAI");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", e),
            )
                .into_response();
        }
    };

    info!("AssemblyAI upload request completed successfully");
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        bytes,
    )
        .into_response()
}

/// Proxy handler for AssemblyAI batch transcription (start transcription)
#[instrument(skip_all)]
async fn proxy_assemblyai_transcript(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_assemblyai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    info!("Received AssemblyAI transcript request");

    let response = match HTTP_CLIENT
        .post("https://api.assemblyai.com/v2/transcript")
        .header("Authorization", api_key)
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to start AssemblyAI transcription");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from AssemblyAI");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "AssemblyAI API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "Failed to read response bytes from AssemblyAI");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", e),
            )
                .into_response();
        }
    };

    info!("AssemblyAI transcript request completed successfully");
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        bytes,
    )
        .into_response()
}

// =============================================================================
// Router
// =============================================================================

/// Proxy handler for OpenAI image generation (DALL-E) endpoint
#[instrument(skip_all)]
async fn proxy_openai_images(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // Check user has valid access
    if let Err(response) = check_user_access(&state, &user, request_workspace(&headers)).await {
        return response;
    }

    let api_key = match get_openai_key() {
        Ok(key) => key,
        Err(response) => return response,
    };

    info!("Received OpenAI image generation request");

    let response = match HTTP_CLIENT
        .post("https://api.openai.com/v1/images/generations")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            error!(error = %e, "Failed to send image generation request to OpenAI");
            return (
                StatusCode::BAD_GATEWAY,
                format!("Failed to send request: {}", e),
            )
                .into_response();
        }
    };

    let status = response.status();
    debug!(status = %status, "Received response from OpenAI images");

    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        error!(status = %status, error = %error_text, "OpenAI images API returned error");
        return (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            error_text,
        )
            .into_response();
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            error!(error = %e, "Failed to read response bytes from OpenAI images");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read response: {}", e),
            )
                .into_response();
        }
    };

    info!("OpenAI image generation request completed successfully");
    (StatusCode::OK, bytes).into_response()
}

// =============================================================================

/// Create the proxy router with all AI provider endpoints
///
/// Endpoints:
/// - POST /openai/chat - OpenAI chat completions
/// - POST /openai/responses - OpenAI Responses API (hosted tools)
/// - POST /openai/embeddings - OpenAI embeddings
/// - POST /openai/images - OpenAI image generation (DALL-E)
/// - POST /groq/chat - Groq chat completions (LLaMA 3.3)
/// - POST /assemblyai/realtime/token - Get AssemblyAI real-time WebSocket token
/// - POST /assemblyai/upload - Upload audio file to AssemblyAI
/// - POST /assemblyai/transcript - Start AssemblyAI batch transcription
pub fn proxy_router() -> Router<Arc<AuthState>> {
    Router::new()
        // Same-origin media proxy endpoints for COEP-safe avatars/favicons.
        .route("/image", get(proxy_external_image))
        .route("/favicon", get(proxy_favicon))
        // OpenAI endpoints
        .route("/openai/chat", post(proxy_openai_chat))
        .route("/openai/responses", post(proxy_openai_responses))
        .route("/agent/tool", post(agent_tools::execute))
        .route("/openai/embeddings", post(proxy_openai_embeddings))
        .route("/openai/images", post(proxy_openai_images))
        // Groq endpoints
        .route("/groq/chat", post(proxy_groq_chat))
        // Hunter contact discovery
        .merge(public_api_router())
        // AssemblyAI endpoints
        .route(
            "/assemblyai/realtime/token",
            post(proxy_assemblyai_realtime_token),
        )
        .route("/assemblyai/upload", post(proxy_assemblyai_upload))
        .route("/assemblyai/transcript", post(proxy_assemblyai_transcript))
}

/// Non-AI product enrichment exposed to the versioned agent API.
pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new().routes(routes!(proxy_hunter_domain_search))
}

#[cfg(test)]
mod hunter_tests {
    use super::{cache_favicon, cached_favicon, favicon_request_lock, normalize_hunter_domain};
    use axum::http::StatusCode;
    use std::sync::Arc;

    #[test]
    fn normalizes_company_domains_without_accepting_arbitrary_urls() {
        assert_eq!(
            normalize_hunter_domain("https://www.Example.com/about"),
            Some("example.com".to_string())
        );
        assert_eq!(normalize_hunter_domain("not a domain"), None);
        assert_eq!(normalize_hunter_domain("localhost"), None);
    }

    #[test]
    fn caches_favicon_bytes_and_reuses_per_key_request_locks() {
        let key = "favicon-cache-test.invalid:32";
        cache_favicon(key.to_string(), StatusCode::OK, "image/png", vec![1, 2, 3]);
        let cached = cached_favicon(key).expect("favicon should be cached");
        assert_eq!(cached.status, StatusCode::OK);
        assert_eq!(cached.body, vec![1, 2, 3]);

        let first = favicon_request_lock(key);
        let second = favicon_request_lock(key);
        assert!(Arc::ptr_eq(&first, &second));
    }
}
