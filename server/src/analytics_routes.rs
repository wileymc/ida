use axum::{
    extract::{Extension, Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use url::Url;

use crate::analytics::{Analytics, TrackEventRequest, WebsiteAnalyticsEvent};
use crate::auth::AuthState;

#[derive(Debug, Deserialize)]
pub struct AccessRequestPayload {
    pub email: String,
    #[serde(default)]
    pub how_can_we_help: Option<String>,
    // Honeypot: real clients leave this empty. The deliberately ordinary name
    // makes it likely that generic form-filling bots will populate it.
    #[serde(default)]
    pub company_website: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct WebsiteAnalyticsPayload {
    pub event_name: String,
    pub path: String,
    pub hostname: String,
    #[serde(default)]
    pub referrer: Option<String>,
    #[serde(default)]
    pub utm_source: Option<String>,
    #[serde(default)]
    pub utm_medium: Option<String>,
    #[serde(default)]
    pub utm_campaign: Option<String>,
    #[serde(default)]
    pub utm_content: Option<String>,
    #[serde(default)]
    pub utm_term: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub screen_width: Option<u32>,
    #[serde(default)]
    pub webdriver: bool,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
}

const ACCESS_REQUEST_WINDOW: Duration = Duration::from_secs(15 * 60);
const ACCESS_REQUEST_LIMIT: usize = 5;
const WEBSITE_ANALYTICS_WINDOW: Duration = Duration::from_secs(60);
const WEBSITE_ANALYTICS_LIMIT: usize = 180;
static WEBSITE_ANALYTICS_HASH_SALT: LazyLock<String> = LazyLock::new(|| {
    std::env::var("ANALYTICS_HASH_SALT")
        .ok()
        .filter(|value| value.trim().len() >= 16)
        .unwrap_or_else(|| {
            tracing::warn!(
                "ANALYTICS_HASH_SALT is not configured; anonymous visitor counts will reset when the server restarts"
            );
            uuid::Uuid::new_v4().to_string()
        })
});

#[derive(Debug)]
struct AccessRequestRateLimiter {
    attempts: Mutex<HashMap<String, VecDeque<Instant>>>,
}

#[derive(Debug)]
struct WebsiteAnalyticsRateLimiter {
    attempts: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl WebsiteAnalyticsRateLimiter {
    fn new() -> Self {
        Self {
            attempts: Mutex::new(HashMap::new()),
        }
    }

    fn check(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut attempts = self
            .attempts
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        attempts.retain(|_, timestamps| {
            timestamps.retain(|timestamp| {
                now.saturating_duration_since(*timestamp) < WEBSITE_ANALYTICS_WINDOW
            });
            !timestamps.is_empty()
        });
        let timestamps = attempts.entry(key.to_string()).or_default();
        if timestamps.len() >= WEBSITE_ANALYTICS_LIMIT {
            return false;
        }
        timestamps.push_back(now);
        true
    }
}

impl AccessRequestRateLimiter {
    fn new() -> Self {
        Self {
            attempts: Mutex::new(HashMap::new()),
        }
    }

    fn check(&self, keys: &[String]) -> bool {
        self.check_at(keys, Instant::now())
    }

    fn check_at(&self, keys: &[String], now: Instant) -> bool {
        let mut attempts = self
            .attempts
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        // Prune every key on each contact-form request. This endpoint is low
        // traffic, and doing so keeps the in-memory limiter bounded over time.
        attempts.retain(|_, timestamps| {
            timestamps.retain(|timestamp| {
                now.saturating_duration_since(*timestamp) < ACCESS_REQUEST_WINDOW
            });
            !timestamps.is_empty()
        });

        if keys.iter().any(|key| {
            attempts
                .get(key)
                .is_some_and(|timestamps| timestamps.len() >= ACCESS_REQUEST_LIMIT)
        }) {
            return false;
        }

        for key in keys {
            attempts.entry(key.clone()).or_default().push_back(now);
        }

        true
    }
}

/// Require an authenticated super admin before reading cross-workspace metrics.
/// Event intake and access request submission retain their separate public policies.
pub(crate) struct AnalyticsAdmin;

impl axum::extract::FromRequestParts<Arc<AuthState>> for AnalyticsAdmin {
    type Rejection = crate::auth::AuthError;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &Arc<AuthState>,
    ) -> Result<Self, Self::Rejection> {
        let user = crate::auth::AuthenticatedUser::from_request_parts(parts, state).await?;
        crate::admin::check_super_admin(&user, &state.db).await?;
        Ok(Self)
    }
}

pub fn analytics_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/track", post(track_event))
        .route("/stats", get(get_stats))
        .route("/stats/last-days/{days}", get(get_stats_last_days))
        .route("/stats/errors", get(get_error_stats))
        .route("/stats/performance", get(get_performance_stats))
        .route("/events/recent", get(get_recent_events))
        .route("/users", get(get_users))
        .route("/access-requests", post(submit_access_request))
        .route("/website/track", post(track_website_event))
        .layer(Extension(Arc::new(AccessRequestRateLimiter::new())))
        .layer(Extension(Arc::new(WebsiteAnalyticsRateLimiter::new())))
}

fn clipped(value: Option<&str>, max_chars: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(max_chars).collect())
}

fn valid_website_event_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '_'
        })
}

fn is_bot_user_agent(user_agent: &str) -> bool {
    let normalized = user_agent.to_ascii_lowercase();
    normalized.is_empty()
        || [
            "bot",
            "crawler",
            "spider",
            "headless",
            "scrapy",
            "curl/",
            "wget/",
            "python-requests",
            "python-httpx",
            "go-http-client",
            "java/",
            "libwww-perl",
            "facebookexternalhit",
            "slackbot",
            "discordbot",
            "whatsapp",
            "preview",
        ]
        .iter()
        .any(|needle| normalized.contains(needle))
}

fn classify_client(user_agent: &str, screen_width: Option<u32>) -> (String, String, String) {
    let ua = user_agent.to_ascii_lowercase();
    let device = if ua.contains("ipad") || ua.contains("tablet") {
        "Tablet"
    } else if ua.contains("mobile")
        || ua.contains("iphone")
        || ua.contains("android")
        || screen_width.is_some_and(|width| width < 768)
    {
        "Mobile"
    } else {
        "Desktop"
    };
    let browser = if ua.contains("edg/") {
        "Edge"
    } else if ua.contains("firefox/") {
        "Firefox"
    } else if ua.contains("chrome/") || ua.contains("crios/") {
        "Chrome"
    } else if ua.contains("safari/") {
        "Safari"
    } else {
        "Other"
    };
    let operating_system = if ua.contains("iphone") || ua.contains("ipad") {
        "iOS"
    } else if ua.contains("android") {
        "Android"
    } else if ua.contains("mac os") || ua.contains("macintosh") {
        "macOS"
    } else if ua.contains("windows") {
        "Windows"
    } else if ua.contains("linux") {
        "Linux"
    } else {
        "Other"
    };
    (
        device.to_string(),
        browser.to_string(),
        operating_system.to_string(),
    )
}

fn analytics_source(utm_source: Option<&str>, referrer_host: Option<&str>) -> String {
    if let Some(source) = clipped(utm_source, 120) {
        return source;
    }
    let Some(host) = referrer_host else {
        return "Direct / none".to_string();
    };
    let host = host.trim_start_matches("www.").to_ascii_lowercase();
    let known_source = if host.contains("google.") {
        "Google"
    } else if host.contains("bing.") {
        "Bing"
    } else if host == "duckduckgo.com" {
        "DuckDuckGo"
    } else if host == "search.yahoo.com" {
        "Yahoo"
    } else if host.contains("linkedin.") {
        "LinkedIn"
    } else if host == "x.com" || host.contains("twitter.") {
        "X / Twitter"
    } else if host.contains("reddit.") {
        "Reddit"
    } else if host.contains("chatgpt.") || host.contains("openai.") {
        "ChatGPT"
    } else if host.contains("perplexity.") {
        "Perplexity"
    } else if host.contains("claude.") {
        "Claude"
    } else if host.contains("gemini.") {
        "Gemini"
    } else if host.contains("copilot.") {
        "Microsoft Copilot"
    } else {
        return host.chars().take(160).collect();
    };
    known_source.to_string()
}

fn sanitized_metadata(value: Option<serde_json::Value>) -> serde_json::Value {
    let Some(serde_json::Value::Object(object)) = value else {
        return json!({});
    };
    let sanitized: serde_json::Map<String, serde_json::Value> = object
        .into_iter()
        .filter(|(key, value)| {
            key.len() <= 40
                && key.chars().all(|character| {
                    character.is_ascii_lowercase() || character.is_ascii_digit() || character == '_'
                })
                && matches!(
                    value,
                    serde_json::Value::String(_)
                        | serde_json::Value::Number(_)
                        | serde_json::Value::Bool(_)
                )
        })
        .take(12)
        .map(|(key, value)| {
            let value = match value {
                serde_json::Value::String(text) => {
                    serde_json::Value::String(text.chars().take(200).collect())
                }
                other => other,
            };
            (key, value)
        })
        .collect();
    serde_json::Value::Object(sanitized)
}

async fn track_website_event(
    State(auth_state): State<Arc<AuthState>>,
    Extension(rate_limiter): Extension<Arc<WebsiteAnalyticsRateLimiter>>,
    headers: HeaderMap,
    Json(payload): Json<WebsiteAnalyticsPayload>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    let user_agent = headers
        .get("user-agent")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let cross_site = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("cross-site"));
    if payload.webdriver || cross_site || is_bot_user_agent(user_agent) {
        return Ok((StatusCode::ACCEPTED, Json(json!({ "status": "ignored" }))));
    }

    let event_name = payload.event_name.trim().to_ascii_lowercase();
    let session_id = payload.session_id.trim();
    let hostname = payload.hostname.trim().to_ascii_lowercase();
    if !valid_website_event_name(&event_name)
        || session_id.len() < 16
        || session_id.len() > 80
        || !session_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
        || hostname.is_empty()
        || hostname.len() > 253
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Invalid analytics event".to_string(),
        ));
    }

    let ip = client_ip(&headers);
    let rate_limit_key = ip
        .map(|value| value.to_string())
        .unwrap_or_else(|| format!("session:{session_id}"));
    if !rate_limiter.check(&rate_limit_key) {
        return Ok((StatusCode::ACCEPTED, Json(json!({ "status": "ignored" }))));
    }

    let path = clipped(Some(&payload.path), 500).unwrap_or_else(|| "/".to_string());
    if !path.starts_with('/') {
        return Err((
            StatusCode::BAD_REQUEST,
            "Invalid analytics path".to_string(),
        ));
    }
    let referrer_host = payload
        .referrer
        .as_deref()
        .and_then(|value| Url::parse(value).ok())
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .filter(|referrer| referrer != &hostname);
    let source = analytics_source(payload.utm_source.as_deref(), referrer_host.as_deref());
    let country_code = ["cf-ipcountry", "fly-client-country"]
        .iter()
        .find_map(|name| headers.get(*name).and_then(|value| value.to_str().ok()))
        .map(str::trim)
        .filter(|value| {
            value.len() == 2
                && value
                    .chars()
                    .all(|character| character.is_ascii_alphabetic())
        })
        .map(str::to_ascii_uppercase);
    let visitor_material = ip
        .map(|value| value.to_string())
        .unwrap_or_else(|| session_id.to_string());
    let visitor_id = format!(
        "{:x}",
        Sha256::digest(format!(
            "{}|{}|{}|{}",
            WEBSITE_ANALYTICS_HASH_SALT.as_str(),
            chrono::Utc::now().date_naive(),
            visitor_material,
            user_agent
        ))
    );
    let (device_type, browser, operating_system) =
        classify_client(user_agent, payload.screen_width);
    let event = WebsiteAnalyticsEvent {
        event_name,
        path,
        hostname,
        referrer_host,
        source,
        utm_medium: clipped(payload.utm_medium.as_deref(), 120),
        utm_campaign: clipped(payload.utm_campaign.as_deref(), 160),
        utm_content: clipped(payload.utm_content.as_deref(), 160),
        utm_term: clipped(payload.utm_term.as_deref(), 160),
        session_id: session_id.to_string(),
        visitor_id,
        country_code,
        device_type,
        browser,
        operating_system,
        metadata: sanitized_metadata(payload.metadata),
    };
    Analytics::track_website_event(auth_state.db.get_pool(), &event)
        .await
        .map_err(|error| {
            tracing::warn!(error = %error, "Failed to record website analytics event");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to record analytics event".to_string(),
            )
        })?;

    Ok((StatusCode::ACCEPTED, Json(json!({ "status": "tracked" }))))
}

fn valid_lead_email(email: &str) -> bool {
    if email.is_empty() || email.len() > 254 || email.chars().any(char::is_whitespace) {
        return false;
    }

    let mut parts = email.split('@');
    let Some(local) = parts.next() else {
        return false;
    };
    let Some(domain) = parts.next() else {
        return false;
    };
    if parts.next().is_some() || local.is_empty() || local.len() > 64 {
        return false;
    }

    let labels: Vec<_> = domain.split('.').collect();
    labels.len() >= 2
        && labels.iter().all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '-')
        })
}

fn validate_lead_message(message: Option<&str>) -> Result<&str, &'static str> {
    let Some(message) = message.map(str::trim).filter(|message| !message.is_empty()) else {
        return Err("Please tell us briefly how we can help");
    };

    if message.chars().count() > 2_000 {
        return Err("Please keep your message under 2,000 characters");
    }

    // Numeric-only and phone-number-only payloads are the current dominant
    // spam pattern. Requiring a few letters still permits very short, genuine
    // requests such as "Demo" or "Pricing".
    if message
        .chars()
        .filter(|character| character.is_alphabetic())
        .count()
        < 3
    {
        return Err("Please add a short description of how we can help");
    }

    Ok(message)
}

fn client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    // These headers are overwritten by the production edge proxies. Do not
    // trust X-Forwarded-For here: clients can supply it when reaching a server
    // without a trusted proxy in front of it.
    ["fly-client-ip", "cf-connecting-ip"]
        .iter()
        .find_map(|name| {
            headers
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<IpAddr>().ok())
        })
}

async fn track_event(
    State(auth_state): State<Arc<AuthState>>,
    Json(payload): Json<TrackEventRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    Analytics::track_event(
        auth_state.db.get_pool(),
        &payload.event_type,
        payload.event_data,
        payload.user_email.as_deref(),
        payload.version.as_deref(),
    )
    .await
    .map_err(|e| {
        eprintln!("[ERROR] Failed to track event: {}", e);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to track event".to_string(),
        )
    })?;

    Ok(Json(json!({ "status": "tracked" })))
}

async fn get_stats(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let stats = Analytics::get_stats(auth_state.db.get_pool())
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get stats: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get stats".to_string(),
            )
        })?;

    Ok(Json(json!(stats)))
}

async fn get_stats_last_days(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
    Path(days): Path<i32>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    if days < 1 || days > 365 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Days must be between 1 and 365".to_string(),
        ));
    }

    let stats = Analytics::get_stats_last_days(auth_state.db.get_pool(), days)
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get daily stats: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get daily stats".to_string(),
            )
        })?;

    Ok(Json(json!(stats)))
}

async fn get_recent_events(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let events = Analytics::get_recent_events(auth_state.db.get_pool(), 1000)
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get recent events: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get recent events".to_string(),
            )
        })?;

    Ok(Json(json!(events)))
}

async fn get_users(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let users = auth_state.db.list_all_users(Some(500)).await.map_err(|e| {
        eprintln!("[ERROR] Failed to get users: {}", e);
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to get users".to_string(),
        )
    })?;

    let desktop_clients = Analytics::get_latest_desktop_clients(auth_state.db.get_pool())
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get latest desktop clients: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get desktop client information".to_string(),
            )
        })?;
    let desktop_clients_by_email: HashMap<_, _> = desktop_clients
        .into_iter()
        .map(|client| (client.user_email.clone(), client))
        .collect();

    let users: Vec<serde_json::Value> = users
        .into_iter()
        .map(|mut user| {
            let email_key = user.email.trim().to_lowercase();
            if crate::subscription::is_allowlisted_email(&email_key) {
                user.access_source = "beta".to_string();
                user.access_status = "active".to_string();
                user.access_expires_at = None;
            }
            let desktop_client = desktop_clients_by_email.get(&email_key);
            let mut value = serde_json::to_value(user).unwrap_or_else(|_| json!({}));
            if let Some(object) = value.as_object_mut() {
                object.insert(
                    "last_desktop_app_version".to_string(),
                    json!(desktop_client.map(|client| client.app_version.as_str())),
                );
                object.insert(
                    "last_desktop_seen_at".to_string(),
                    json!(desktop_client.map(|client| client.last_seen_at)),
                );
            }
            value
        })
        .collect();

    let total_count = auth_state
        .db
        .get_user_count()
        .await
        .unwrap_or(users.len() as i64);

    Ok(Json(json!({
        "users": users,
        "total_count": total_count
    })))
}

async fn submit_access_request(
    State(auth_state): State<Arc<AuthState>>,
    Extension(rate_limiter): Extension<Arc<AccessRequestRateLimiter>>,
    headers: HeaderMap,
    Json(payload): Json<AccessRequestPayload>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, String)> {
    if payload
        .company_website
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
    {
        tracing::info!("Discarded contact-form submission that filled the honeypot");
        return Ok((
            StatusCode::OK,
            Json(json!({
                "success": true,
                "message": "Thanks! We'll be in touch soon."
            })),
        ));
    }

    let email = payload.email.trim().to_lowercase();

    if !valid_lead_email(&email) {
        return Ok((
            StatusCode::OK,
            Json(json!({
                "success": false,
                "message": "Please enter a valid email address"
            })),
        ));
    }

    let how_can_we_help = match validate_lead_message(payload.how_can_we_help.as_deref()) {
        Ok(message) => message,
        Err(message) => {
            return Ok((
                StatusCode::OK,
                Json(json!({ "success": false, "message": message })),
            ));
        }
    };

    let client_key = client_ip(&headers)
        .map(|ip| format!("ip:{ip}"))
        // Production traffic has a trusted edge header. Fail closed when it is
        // absent so direct-to-origin requests cannot bypass IP throttling.
        .unwrap_or_else(|| "ip:unknown".to_string());
    let rate_limit_keys = vec![format!("email:{email}"), client_key];
    if !rate_limiter.check(&rate_limit_keys) {
        tracing::warn!(lead_email = %email, "Rate-limited contact-form submission");
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "success": false,
                "message": "Too many requests. Please wait a few minutes and try again."
            })),
        ));
    }

    Analytics::submit_access_request(auth_state.db.get_pool(), &email, Some(how_can_we_help))
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to submit access request: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to submit access request".to_string(),
            )
        })?;

    let notification_email = email.clone();
    let notification_message = how_can_we_help.to_owned();
    tokio::spawn(async move {
        if let Err(error) = crate::email::send_access_request_notification(
            &notification_email,
            Some(&notification_message),
        )
        .await
        {
            tracing::warn!(
                error = %error,
                lead_email = %notification_email,
                "Failed to send access request notification"
            );
        }
    });

    Ok((
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": "Thanks! We'll be in touch soon."
        })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_lead_email_structure() {
        assert!(valid_lead_email("person+sales@example.com"));
        assert!(!valid_lead_email("person@example"));
        assert!(!valid_lead_email("person@@example.com"));
        assert!(!valid_lead_email("person@-example.com"));
    }

    #[test]
    fn rejects_empty_and_numeric_only_lead_messages() {
        assert!(validate_lead_message(None).is_err());
        assert!(validate_lead_message(Some("3035550199")).is_err());
        assert!(validate_lead_message(Some("(303) 555-0199")).is_err());
        assert!(validate_lead_message(Some("Need a demo")).is_ok());
    }

    #[test]
    fn rate_limiter_blocks_the_sixth_attempt_in_the_window() {
        let limiter = AccessRequestRateLimiter::new();
        let keys = vec!["ip:192.0.2.10".to_string()];
        let start = Instant::now();

        for offset in 0..ACCESS_REQUEST_LIMIT {
            assert!(limiter.check_at(&keys, start + Duration::from_secs(offset as u64)));
        }
        assert!(!limiter.check_at(&keys, start + Duration::from_secs(30)));
        assert!(limiter.check_at(&keys, start + ACCESS_REQUEST_WINDOW));
    }

    #[test]
    fn extracts_only_trusted_edge_client_ip_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "192.0.2.1".parse().unwrap());
        assert_eq!(client_ip(&headers), None);

        headers.insert("fly-client-ip", "2001:db8::1".parse().unwrap());
        assert_eq!(client_ip(&headers), "2001:db8::1".parse::<IpAddr>().ok());
    }

    #[test]
    fn filters_known_bots_without_rejecting_normal_browsers() {
        assert!(is_bot_user_agent("Mozilla/5.0 compatible; Googlebot/2.1"));
        assert!(is_bot_user_agent("curl/8.7.1"));
        assert!(!is_bot_user_agent(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36"
        ));
    }

    #[test]
    fn classifies_search_and_ai_referral_sources() {
        assert_eq!(analytics_source(None, Some("www.google.com")), "Google");
        assert_eq!(analytics_source(None, Some("chatgpt.com")), "ChatGPT");
        assert_eq!(analytics_source(None, Some("duckduckgo.com")), "DuckDuckGo");
        assert_eq!(analytics_source(None, Some("search.yahoo.com")), "Yahoo");
        assert_eq!(
            analytics_source(Some("founder-newsletter"), Some("google.com")),
            "founder-newsletter"
        );
        assert_eq!(analytics_source(None, None), "Direct / none");
    }

    #[test]
    fn analytics_metadata_keeps_only_small_primitive_properties() {
        let metadata = sanitized_metadata(Some(json!({
            "label": "Talk to the team",
            "target_path": "/contact",
            "nested": { "email": "private@example.com" },
            "Bad Key": "discarded"
        })));
        assert_eq!(metadata.get("label"), Some(&json!("Talk to the team")));
        assert_eq!(metadata.get("target_path"), Some(&json!("/contact")));
        assert!(metadata.get("nested").is_none());
        assert!(metadata.get("Bad Key").is_none());
    }
}

async fn get_error_stats(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let stats = Analytics::get_error_stats(auth_state.db.get_pool())
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get error stats: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get error stats".to_string(),
            )
        })?;

    Ok(Json(json!(stats)))
}

async fn get_performance_stats(
    _admin: AnalyticsAdmin,
    State(auth_state): State<Arc<AuthState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let stats = Analytics::get_performance_stats(auth_state.db.get_pool())
        .await
        .map_err(|e| {
            eprintln!("[ERROR] Failed to get performance stats: {}", e);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to get performance stats".to_string(),
            )
        })?;

    Ok(Json(json!(stats)))
}
