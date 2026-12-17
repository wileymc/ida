mod account_merge;
mod account_research;
mod admin;
mod analytics;
mod analytics_routes;
mod auth;
mod bugs;
mod calendar;
mod db;
mod email;
mod gong;
mod note_crdt;
mod oauth;
mod people;
mod proxy;
mod public_api;
mod realtime;
mod stripe_webhooks;
mod subscription;
mod sync;
mod tracing_analytics;
mod transcription_speakers;
mod website_seo;
mod workspace_domain_join;
mod workspace_features;

// Shared realtime/sync wire types live in the `ida_sync` crate. Many server modules
// reference them via `crate::sync_types::*` for readability.
pub use ida_sync as sync_types;

use axum::{
    http::{
        header::{self, HeaderName},
        HeaderValue, Method, StatusCode,
    },
    routing::{any, get},
    Json, Router,
};
use serde::Serialize;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tower_http::{cors::CorsLayer, services::ServeDir, services::ServeFile, trace::TraceLayer};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

use crate::admin::admin_router;
use crate::analytics::Analytics;
use crate::analytics_routes::analytics_router;
use crate::auth::AuthState;
use crate::bugs::{bug_admin_router, bug_router};
use crate::calendar::calendar_router;
use crate::db::CloudDB;
use crate::email::{email_router, spawn_notification_worker};
use crate::gong::gong_router;
use crate::oauth::auth_router;
use crate::proxy::proxy_router;
use crate::realtime::{realtime_router, RealtimeHub};
use crate::subscription::subscription_router;
use crate::sync::sync_router;
use crate::tracing_analytics::ErrorAnalyticsLayer;

fn static_website(website_dir: &Path) -> ServeDir<tower_http::set_status::SetStatus<ServeFile>> {
    // Astro generates directory indexes for clean URLs. Missing paths must return
    // 404 instead of serving the homepage with a success status.
    ServeDir::new(website_dir)
        .append_index_html_on_directories(true)
        .not_found_service(ServeFile::new(website_dir.join("404.html")))
}

#[cfg(test)]
mod website_tests {
    use super::static_website;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn clean_urls_and_missing_pages_have_correct_statuses() {
        let root = tempfile::tempdir().unwrap();
        let service_dir = root.path().join("services/workflow-automation");
        std::fs::create_dir_all(&service_dir).unwrap();
        std::fs::write(root.path().join("index.html"), "homepage").unwrap();
        std::fs::write(service_dir.join("index.html"), "workflow service").unwrap();
        std::fs::write(root.path().join("404.html"), "page not found").unwrap();
        std::fs::write(root.path().join("robots.txt"), "User-agent: *\nAllow: /\n").unwrap();

        for (path, status, body) in [
            ("/", StatusCode::OK, "homepage"),
            (
                "/services/workflow-automation/",
                StatusCode::OK,
                "workflow service",
            ),
            ("/missing-page", StatusCode::NOT_FOUND, "page not found"),
            (
                "/missing-image.png",
                StatusCode::NOT_FOUND,
                "page not found",
            ),
            ("/robots.txt", StatusCode::OK, "User-agent: *\nAllow: /\n"),
        ] {
            let response = static_website(root.path())
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{path}");
            if path == "/robots.txt" {
                assert!(response.headers()["content-type"]
                    .to_str()
                    .unwrap()
                    .starts_with("text/plain"));
            }
            let bytes = to_bytes(Body::new(response.into_body()), 4096)
                .await
                .unwrap();
            assert_eq!(bytes.as_ref(), body.as_bytes(), "{path}");
        }

        let response = static_website(root.path())
            .oneshot(
                Request::builder()
                    .uri("/services/workflow-automation")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(
            response.headers()["location"],
            "/services/workflow-automation/"
        );
    }
}

#[derive(Serialize)]
struct HealthResponse {
    status: String,
    version: String,
    timestamp: i64,
}

#[derive(Serialize)]
struct DetailedHealthResponse {
    status: String,
    version: String,
    timestamp: i64,
    database: String,
    total_users: i64,
    daily_active_users: i64,
    errors_last_hour: i64,
    events_today: i64,
}

#[derive(Serialize)]
struct VersionResponse {
    version: String,
}

#[derive(Serialize)]
struct ApiNotFoundResponse {
    error: String,
    message: String,
}

fn server_version() -> String {
    std::env::var("APP_VERSION")
        .or_else(|_| std::env::var("FLY_RELEASE_ID"))
        .or_else(|_| std::env::var("FLY_IMAGE_REF"))
        .unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_string())
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_string(),
        version: server_version(),
        timestamp: chrono::Utc::now().timestamp(),
    })
}

async fn version() -> Json<VersionResponse> {
    Json(VersionResponse {
        version: server_version(),
    })
}

async fn api_not_found() -> (StatusCode, Json<ApiNotFoundResponse>) {
    (
        StatusCode::NOT_FOUND,
        Json(ApiNotFoundResponse {
            error: "not_found".to_string(),
            message: "Unknown API route".to_string(),
        }),
    )
}

fn parse_origin(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Relative paths (e.g. "/") are not valid CORS origins.
    if trimmed.starts_with('/') {
        return None;
    }

    if let Ok(url) = url::Url::parse(trimmed) {
        let host = url.host_str()?;
        let mut origin = format!("{}://{}", url.scheme(), host);
        if let Some(port) = url.port() {
            origin.push_str(&format!(":{}", port));
        }
        return Some(origin);
    }

    None
}

fn build_cors_layer() -> CorsLayer {
    let mut allowed_origins: Vec<HeaderValue> = if matches!(
        std::env::var("ENVIRONMENT").as_deref(),
        Ok("production" | "staging")
    ) {
        vec![]
    } else {
        vec![
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://127.0.0.1:5173"),
            HeaderValue::from_static("http://localhost:1420"),
            HeaderValue::from_static("http://127.0.0.1:1420"),
        ]
    };

    for env_key in ["WEBAPP_URL", "PUBLIC_URL"] {
        if let Ok(value) = std::env::var(env_key) {
            if let Some(origin) = parse_origin(&value) {
                if let Ok(header) = HeaderValue::from_str(&origin) {
                    if !allowed_origins.contains(&header) {
                        allowed_origins.push(header);
                    }
                }
            }
        }
    }

    CorsLayer::new()
        .allow_origin(allowed_origins)
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::ACCEPT,
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ORIGIN,
            HeaderName::from_static("x-requested-with"),
            HeaderName::from_static("x-ida-workspace-id"),
        ])
}

async fn health_detailed(
    _admin: analytics_routes::AnalyticsAdmin,
    axum::extract::State(state): axum::extract::State<Arc<AuthState>>,
) -> Json<DetailedHealthResponse> {
    let total_users = state.db.get_user_count().await.unwrap_or(0);

    // Get daily active users (logged in within last 24 hours)
    let twenty_four_hours_ago = chrono::Utc::now().timestamp() - 86400;
    let daily_active_users: (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM users WHERE last_login_at >= $1")
            .bind(twenty_four_hours_ago)
            .fetch_one(state.db.get_pool())
            .await
            .unwrap_or((0,));

    // Get errors in last hour
    let one_hour_ago = chrono::Utc::now() - chrono::Duration::hours(1);
    let errors_last_hour: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM analytics_events WHERE event_type IN ('error', 'panic') AND created_at >= $1"
    )
    .bind(one_hour_ago)
    .fetch_one(state.db.get_pool())
    .await
    .unwrap_or((0,));

    // Get events today
    let today_start = chrono::Utc::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap();
    let events_today: (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM analytics_events WHERE created_at >= $1")
            .bind(today_start)
            .fetch_one(state.db.get_pool())
            .await
            .unwrap_or((0,));

    Json(DetailedHealthResponse {
        status: "ok".to_string(),
        version: server_version(),
        timestamp: chrono::Utc::now().timestamp(),
        database: "connected".to_string(),
        total_users,
        daily_active_users: daily_active_users.0,
        errors_last_hour: errors_last_hour.0,
        events_today: events_today.0,
    })
}

#[tokio::main]
async fn main() {
    // Load env files in layers so local server config and monorepo secrets both work.
    // Existing process env vars always win over file values.
    for env_path in [".env", ".env.local", "../.env", "../.env.local"] {
        if Path::new(env_path).exists() {
            dotenvy::from_path(env_path).expect("Invalid environment file");
        }
    }

    // Initialize the cloud database (Postgres)
    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set");

    println!("Connecting to Postgres database");

    let db = CloudDB::new(&database_url)
        .await
        .expect("Failed to initialize database");
    let db = Arc::new(db);

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "ida_server=debug,tower_http=debug".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .with(ErrorAnalyticsLayer::new(
            db.get_pool().clone(),
            server_version(),
        ))
        .init();

    tracing::info!("Connected to Postgres database");

    // Background purge for expired soft-deleted vaults (best effort).
    {
        let db_for_purge = db.clone();
        tokio::spawn(async move {
            // Startup sweep
            if let Err(err) = db_for_purge.purge_expired_soft_deleted_vaults(25).await {
                tracing::warn!(error = %err, "Failed to purge expired soft-deleted vaults (startup)");
            }

            let mut ticker = tokio::time::interval(Duration::from_secs(60 * 60));
            loop {
                ticker.tick().await;
                match db_for_purge.purge_expired_soft_deleted_vaults(25).await {
                    Ok(purged) => {
                        if purged > 0 {
                            tracing::info!(count = purged, "Purged expired soft-deleted vaults");
                        }
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "Failed to purge expired soft-deleted vaults");
                    }
                }
            }
        });
    }

    // Initialize analytics
    Analytics::init(db.get_pool())
        .await
        .expect("Failed to initialize analytics");

    // Create a default organization for development
    if let Some(org_id) = std::env::var("DEV_ORG_ID").ok().filter(|_| {
        matches!(
            std::env::var("ENVIRONMENT").as_deref(),
            Ok("development" | "local" | "test")
        )
    }) {
        let org_name = std::env::var("DEV_ORG_NAME").unwrap_or_else(|_| "Development".to_string());
        db.create_organization(&org_id, &org_name).await.ok();

        // Add dev user with full permissions if specified
        if let Ok(dev_email) = std::env::var("DEV_USER_EMAIL") {
            db.add_user_permission(&dev_email, &org_id, true, true, true)
                .await
                .ok();
            tracing::info!(
                org_id = %org_id,
                "Added dev user with full permissions"
            );
        }

        // Register domain for auto-join if specified
        if let Ok(domain) = std::env::var("DEV_ORG_DOMAIN") {
            let auto_write = std::env::var("DEV_ORG_DOMAIN_AUTO_WRITE")
                .map(|v| v == "true" || v == "1")
                .unwrap_or(false);
            let auto_discover_vaults = std::env::var("DEV_ORG_DOMAIN_AUTO_DISCOVER_VAULTS")
                .map(|v| v == "true" || v == "1")
                .unwrap_or(true);
            db.add_organization_domain(&domain, &org_id, auto_write, auto_discover_vaults)
                .await
                .ok();
            tracing::info!(
                org_id = %org_id,
                auto_write = auto_write,
                auto_discover_vaults = auto_discover_vaults,
                "Registered domain for auto-join"
            );
        }
    }

    // Create realtime hub for WebSocket connections
    let realtime_hub = Arc::new(RealtimeHub::new());

    // Create auth state with database
    let auth_state = Arc::new(AuthState { db: db.clone() });

    // Transactional email is delivered from a durable outbox so user writes do
    // not wait on SMTP and queued messages survive process restarts.
    spawn_notification_worker(db.clone());
    oauth::background_email::spawn_worker(auth_state.clone());
    account_research::spawn_worker(auth_state.clone());

    // Determine website directory
    let website_dir = std::env::var("WEBSITE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("./website/dist"));

    tracing::info!(path = %website_dir.display(), "Serving static website from");

    let website_service = static_website(&website_dir);

    // Build the application router
    let app = Router::new()
        .route("/health", get(health))
        .route("/version", get(version))
        .route("/health/detailed", get(health_detailed))
        .route("/api/admin/health/detailed", get(health_detailed))
        .nest("/api/v1", public_api::router(auth_state.clone()))
        .nest("/api/auth", auth_router())
        .nest("/api/sync", sync_router(auth_state.clone()))
        .merge(realtime_router(realtime_hub.clone(), db.clone()))
        .nest("/api/admin", admin_router())
        .nest("/api/admin/bugs", bug_admin_router())
        .nest("/api/bugs", bug_router())
        .nest("/api/proxy", proxy_router())
        .nest("/api/subscription", subscription_router())
        .merge(calendar_router(realtime_hub.clone(), auth_state.clone()))
        .merge(oauth::gmail_push::router())
        .nest("/api/email", email_router())
        .merge(gong_router())
        .merge(people::people_router())
        .nest("/api/analytics", analytics_router())
        // Ensure unmatched API routes fail as JSON 404 instead of falling through
        // to the website HTML shell, which obscures routing issues in dev/prod.
        .route("/api/{*path}", any(api_not_found))
        .fallback_service(website_service)
        .with_state(auth_state)
        .layer(build_cors_layer())
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
                tracing::debug_span!(
                    "request",
                    method = %request.method(),
                    path = %request.uri().path(),
                    version = ?request.version()
                )
            }),
        );

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);

    let host = std::env::var("BIND_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port))
        .await
        .unwrap();

    tracing::info!("Server running on http://{host}:{}", port);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .unwrap();
}
